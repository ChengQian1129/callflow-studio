import { messageDetailRequestId } from '../utils/messageDetailIdentity';
import {
  useState,
  useEffect,
  useRef,
  Dispatch,
  SetStateAction,
  useMemo,
  useCallback,
  lazy,
  Suspense,
  type PointerEvent as ReactPointerEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  useId,
} from 'react';
import { ArrowLeft, Check, ChevronDown, ClipboardList, FileText, FolderOpen, GripVertical, LayoutGrid, Maximize2, Monitor, PanelLeft, PanelRight, RotateCcw, Undo2, Redo2, Upload, X } from 'lucide-react';
import clsx from 'clsx';
import RetainedMode from './RetainedMode';
import WorkspaceLoading from './WorkspaceLoading';
import Sidebar from './Sidebar';
import SequenceFlow from './SequenceFlow';
import CaseActionsMenu, { type CaseActionsMenuHandle } from './CaseActionsMenu';
import CaptureDescriptionDialog, { type CaptureDescriptionSession } from './CaptureDescriptionDialog';
import type { CaptureImportDraft, RetainedCaptureSelection } from '../utils/captureImport';
import { authoredReadingGroup } from '../utils/previewMessageGroups';
import PublicProceduresModal from './CaseManager/PublicProceduresModal';
import { loadPreviewMode, loadTruthMode } from '../utils/workspaceModules';
const LazyPreviewMode = lazy(loadPreviewMode);
const LazyTruthMode = lazy(loadTruthMode);
const LazyProcedureMode = lazy(() => import('./ProcedureMode'));
const PropertyPanel = lazy(() => import('./PropertyPanel'));
const AIView = lazy(() => import('./AIView').then(module => ({ default: module.AIView })));
import type { PreviewMode as AIPanelMode } from './AIPreviewPanel';
import type {
  AIPreviewEntry,
  PreviewSelection,
  PreviewSelectionItem,
  GeneratedStep,
  ApplySequenceOptions,
  MessageKey,
  AIExplanation,
  OptimizationSuggestion,
  TraceSelectionItem,
  PreviewSelectionSource,
  ClarifyingQuestion,
  ClarifyingQuestionPayload,
  ConversationSummary,
  SelectionActionNotice,
  WorkspaceApplyMode,
} from '../types/ai';
import { TestStep, MessageStep, GenericStep, StepOperation } from '../types/ie';
import { loadMessageLibraryIndex, loadMessageDetail, clearMessageLibraryCache } from '../utils/dataLoader';
import { applyInstanceRoleMapToSequence, baseFromRole, baseRole, normalizeStepNodes, type InstanceRoleMapV1 } from '../utils/roles';
import type { ReliablePersistQueueHandle } from '../hooks/useReliablePersistQueue';
import { useFocusTrap } from '../hooks/useFocusTrap';
import { useBodyScrollLock } from '../hooks/useBodyScrollLock';
import { useBuildFlowHistory } from '../hooks/useBuildFlowHistory';
import { useAuth } from '../contexts/useAuth';
import { useConfirm } from '../contexts/useConfirm';
import type { CaseRecord, CasesResponse } from '../types/case';
import type { ProcedureLibraryItem, ProcedureShelfItem } from '../types/procedure';
import { useProcedureShelf } from '../hooks/useProcedureShelf';
import { findIETraceOccurrences, type IETraceSourceStep } from '../utils/ieTrace';
import { ErrorBoundary } from './ErrorBoundary';
import { AdminView } from './AdminView';
import {
  applyOverridesToNodes,
  markDefaultValueSource,
  buildIEOverrideLookup,
  buildLookupFromLabelMap,
  normalizeIETracePath,
} from '../utils/ieTree';
import { cloneFlowSteps, flowNotes, flowSteps, moveFlowNote, resolveDescription, isFlowNote } from '../utils/flowContent';
import type { DescriptionPreviewFeedback } from '../utils/descriptionPresentation';
import { canRebindWalkthroughSource, resolveWalkthrough, validateWalkthroughProposal, type ResolvedWalkthroughTarget, type Walkthrough,
  type WalkthroughBinding, type WalkthroughContext } from '../utils/walkthrough';
import { isPublicCase, publicWalkthroughContext } from '../utils/publicCase';
import WalkthroughEditor from './WalkthroughEditor';
import WalkthroughPlayer, { walkthroughReadingEntry, type WalkthroughReadingEntry, type WalkthroughSelection } from './WalkthroughPlayer';
import type { PreviewReadingRestore, PreviewReadingView, PreviewReadingViewHandle } from './PreviewMode';

const clearWindowTimeoutRef = (timerRef: { current: number | null }) => {
  if (typeof window === 'undefined') return;
  if (timerRef.current) {
    window.clearTimeout(timerRef.current);
  }
};

function captureInsertionIndex(steps: TestStep[], index: number) {
  const previous = flowSteps(steps.slice(0, index)).at(-1);
  if (previous?.type !== 'message') return index;
  const anchor = steps.find((step): step is MessageStep => step.type === 'message'
    && Boolean(step.readingGroup?.memberIds.includes(previous.id)));
  const lastId = anchor && authoredReadingGroup(steps, anchor)?.memberIds.at(-1);
  return lastId ? Math.max(index, steps.findIndex(step => step.id === lastId) + 1) : index;
}

const isStubMessageStep = (msgStep: MessageStep) =>
  msgStep.docStatus === 'stub' ||
  msgStep.docStatus === 'stub_invalid' ||
  msgStep.librarySource === 'ai_stub' ||
  Boolean(msgStep.comment && msgStep.comment.includes('AI stub message'));

const normalizeClarifyingQuestionText = (text: string): string => text.trim().replace(/\s+/g, ' ');
const ensureClarificationId = (candidate: string, used: Set<string>, fallbackIndex: number): string => {
  const base = (candidate || `clarification-${fallbackIndex + 1}`).trim() || `clarification-${fallbackIndex + 1}`;
  let trimmed = base.slice(0, 80);
  let suffix = 2;
  while (used.has(trimmed)) {
    const next = `${base}-${suffix}`;
    trimmed = next.slice(0, 80);
    suffix += 1;
  }
  used.add(trimmed);
  return trimmed;
};

const normalizeClarifyingQuestions = (value: unknown): ClarifyingQuestion[] => {
  if (!Array.isArray(value)) return [];
  const used = new Set<string>();
  const normalized: ClarifyingQuestion[] = [];
  value.forEach((item, index) => {
    if (item && typeof item === 'object' && 'id' in item && 'text' in item) {
      const entry = item as ClarifyingQuestion;
      const text = normalizeClarifyingQuestionText(entry.text);
      if (!text) return;
      const id = ensureClarificationId(entry.id, used, index);
      normalized.push({ id, text, raw: entry.raw ?? entry });
      return;
    }
    if (typeof item === 'string') {
      const text = normalizeClarifyingQuestionText(item);
      if (!text) return;
      const id = ensureClarificationId(text.toLowerCase(), used, index);
      normalized.push({ id, text, raw: item });
      return;
    }
    if (item && typeof item === 'object') {
      const payload = item as Record<string, unknown>;
      const candidateText =
        (typeof payload.text === 'string' && payload.text) ||
        (typeof payload.question === 'string' && payload.question) ||
        (typeof payload.label === 'string' && payload.label) ||
        '';
      const text = normalizeClarifyingQuestionText(candidateText);
      if (!text) return;
      const candidateId =
        (typeof payload.id === 'string' && payload.id) || (typeof payload.uid === 'string' && payload.uid) || undefined;
      const id = ensureClarificationId(candidateId ?? text.toLowerCase(), used, index);
      normalized.push({ id, text, raw: payload as ClarifyingQuestionPayload });
    }
  });
  return normalized;
};

const buildStepIdMapping = (previous?: AIPreviewEntry | null, next?: AIPreviewEntry | null): Map<string, string> => {
  const mapping = new Map<string, string>();
  const prevSteps = previous?.displaySteps?.length ? previous.displaySteps : previous?.steps || [];
  const nextSteps = next?.displaySteps?.length ? next.displaySteps : next?.steps || [];
  const count = Math.min(prevSteps.length, nextSteps.length);
  for (let idx = 0; idx < count; idx += 1) {
    const prevId = prevSteps[idx]?.id;
    const nextId = nextSteps[idx]?.id;
    if (prevId && nextId) {
      mapping.set(prevId, nextId);
    }
  }
  return mapping;
};

const rewriteSelectionPreviewLinks = (
  selection: PreviewSelection | null | undefined,
  sourcePreviewId: string,
  nextPreviewId: string,
  idMapping: Map<string, string>,
): PreviewSelection | null | undefined => {
  if (!selection) return selection;
  const nextSelection = selection as PreviewSelection;
  const targetsPreview =
    nextSelection.previewId === sourcePreviewId ||
    nextSelection.items.some((item) => item.source === 'ai_preview' && item.previewId === sourcePreviewId);
  if (!targetsPreview) return selection;
  const remapMessageId = (value?: string): string | undefined => {
    if (!value) return value;
    return idMapping.get(value) ?? value;
  };
  const nextItems: PreviewSelectionItem[] = nextSelection.items.map((item) => {
    if (item.source !== 'ai_preview' || item.previewId !== sourcePreviewId) {
      return item;
    }
    if (item.kind === 'message_step') {
      const mapped = remapMessageId(item.messageId || item.stepUid);
      return {
        ...item,
        previewId: nextPreviewId,
        messageId: mapped ?? item.messageId,
        stepUid: mapped ?? item.stepUid,
      };
    }
    if (item.kind === 'ie_field') {
      return {
        ...item,
        previewId: nextPreviewId,
        messageId: remapMessageId(item.messageId),
      };
    }
    if (item.kind === 'ie_trace') {
      const occurrences = item.occurrences.map((occurrence) => {
        const mapped = remapMessageId(occurrence.messageId);
        return mapped ? { ...occurrence, messageId: mapped } : occurrence;
      });
      return { ...item, previewId: nextPreviewId, occurrences };
    }
    return item;
  });
  const nextPreviewIdValue =
    nextSelection.previewId === sourcePreviewId || !nextSelection.previewId ? nextPreviewId : nextSelection.previewId;
  return {
    ...nextSelection,
    previewId: nextPreviewIdValue,
    items: nextItems,
  };
};
const normalizePreviewEntry = (entryInput: unknown): AIPreviewEntry => {
  const entry =
    entryInput && typeof entryInput === 'object' && !Array.isArray(entryInput)
      ? (entryInput as Record<string, unknown>)
      : {};
  const metaFlags =
    entry.meta && typeof entry.meta === 'object' && !Array.isArray(entry.meta) ? (entry.meta as Record<string, unknown>) : {};

  const steps = Array.isArray(entry.steps) ? (entry.steps as GeneratedStep[]) : [];
  const displaySteps = Array.isArray(entry.displaySteps)
    ? (entry.displaySteps as GeneratedStep[])
    : Array.isArray(entry.display_steps)
      ? (entry.display_steps as GeneratedStep[])
      : undefined;
  const diagnostics = Array.isArray(entry.diagnostics) ? (entry.diagnostics as AIPreviewEntry['diagnostics']) : undefined;
  const clarifications = Array.isArray(entry.clarificationOptions)
    ? (entry.clarificationOptions as AIPreviewEntry['clarificationOptions'])
    : undefined;
  const clarifyingQuestionsRaw = Array.isArray(entry.clarifyingQuestions)
    ? entry.clarifyingQuestions
    : Array.isArray(entry.clarifying_questions)
      ? entry.clarifying_questions
      : undefined;
  const clarifyingQuestions = clarifyingQuestionsRaw ? normalizeClarifyingQuestions(clarifyingQuestionsRaw) : undefined;
  const ieSuggestions = Array.isArray(entry.ieSuggestions)
    ? (entry.ieSuggestions as AIPreviewEntry['ieSuggestions'])
    : Array.isArray(entry.ie_suggestions)
      ? (entry.ie_suggestions as AIPreviewEntry['ieSuggestions'])
      : undefined;
  const followups = Array.isArray(entry.followups) ? (entry.followups as AIPreviewEntry['followups']) : undefined;
  const featureTags = Array.isArray(entry.featureTags) ? (entry.featureTags as string[]) : undefined;

  const tagSet = new Set<string>(featureTags || []);
  if (steps.length || (displaySteps && displaySteps.length)) tagSet.add('steps');
  if (metaFlags.hasDiagnostics === true || (diagnostics && diagnostics.length)) {
    tagSet.add('diagnostics');
  }
  if (metaFlags.hasClarifications === true || (clarifications && clarifications.length)) {
    tagSet.add('clarifications');
  }
  if (metaFlags.hasIeSuggestions === true || (ieSuggestions && ieSuggestions.length)) {
    tagSet.add('ie_suggestions');
  }

  const attachmentSummary =
    entry.attachments && typeof entry.attachments === 'object' && !Array.isArray(entry.attachments)
      ? (entry.attachments as AIPreviewEntry['attachments'])
      : entry.attachments === null
        ? undefined
        : (entry.attachments as AIPreviewEntry['attachments']);
  const naturalLanguage =
    typeof entry.naturalLanguage === 'string'
      ? entry.naturalLanguage
      : typeof entry.notes === 'string'
        ? entry.notes
        : undefined;

  const normalizePreviewActionValue = (value: unknown): AIPreviewEntry['previewAction'] | undefined => {
    if (typeof value !== 'string') return undefined;
    const normalized = value.trim().toLowerCase();
    if (normalized === 'keep' || normalized === 'replace' || normalized === 'append' || normalized === 'clear') {
      return normalized as AIPreviewEntry['previewAction'];
    }
    return undefined;
  };
  const resolvedPreviewAction =
    normalizePreviewActionValue(entry.previewAction) ||
    normalizePreviewActionValue(metaFlags.preview_action) ||
    normalizePreviewActionValue(metaFlags.previewAction);
  const basePreviewId =
    typeof entry.basePreviewId === 'string'
      ? entry.basePreviewId
      : typeof metaFlags.base_preview_id === 'string'
        ? metaFlags.base_preview_id
        : typeof metaFlags.basePreviewId === 'string'
          ? metaFlags.basePreviewId
          : null;

  const id =
    typeof entry.id === 'string'
      ? entry.id
      : typeof entry.preview_uid === 'string'
        ? entry.preview_uid
        : `preview-${Date.now()}`;
  const createdAt =
    typeof entry.createdAt === 'string'
      ? entry.createdAt
      : typeof entry.client_created_at === 'string'
        ? entry.client_created_at
        : new Date().toISOString();

  const updatedAtCandidate =
    typeof entry.updatedAt === 'string'
      ? entry.updatedAt
      : typeof entry.updated_at === 'string'
        ? entry.updated_at
        : typeof metaFlags.updated_at === 'string'
          ? metaFlags.updated_at
          : undefined;
  const updatedAt = updatedAtCandidate || createdAt || new Date().toISOString();

  const revision =
    typeof entry.revision === 'number'
      ? entry.revision
      : typeof metaFlags.revision === 'number'
        ? metaFlags.revision
        : 1;
  const state =
    typeof entry.state === 'string'
      ? (entry.state as AIPreviewEntry['state'])
      : typeof metaFlags.state === 'string'
        ? (metaFlags.state as AIPreviewEntry['state'])
        : undefined;
  const appliedAtStepCount =
    typeof entry.appliedAtStepCount === 'number'
      ? entry.appliedAtStepCount
      : typeof metaFlags.applied_at_step_count === 'number'
        ? metaFlags.applied_at_step_count
        : undefined;
  const source = entry.source === 'image_upload' || entry.source === 'chat' ? entry.source : 'chat';

  const supportToken =
    typeof entry.supportToken === 'string'
      ? entry.supportToken
      : typeof metaFlags.supportToken === 'string'
        ? (metaFlags.supportToken as string)
        : typeof metaFlags.support_token === 'string'
          ? (metaFlags.support_token as string)
          : undefined;

  const normalizeIdxEntry = (raw: unknown): AIPreviewEntry['idxEntry'] | undefined => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
    const mapRaw = (raw as { map?: unknown }).map;
    if (!mapRaw || typeof mapRaw !== 'object' || Array.isArray(mapRaw)) return undefined;
    const map: Record<string, string> = {};
    Object.entries(mapRaw as Record<string, unknown>).forEach(([key, value]) => {
      const idx = String(key).trim();
      const mid = typeof value === 'string' ? value.trim() : String(value ?? '').trim();
      if (!idx || !mid) return;
      map[idx] = mid;
    });
    if (!Object.keys(map).length) return undefined;
    const listRaw = (raw as { list?: unknown }).list;
    const list = Array.isArray(listRaw) ? listRaw.map((item) => String(item).trim()).filter(Boolean) : undefined;
    return list?.length ? { map, list } : { map };
  };

  const idxEntry =
    normalizeIdxEntry(entry.idxEntry) ||
    normalizeIdxEntry(entry.idx_entry) ||
    normalizeIdxEntry(metaFlags.idxEntry) ||
    normalizeIdxEntry(metaFlags.idx_entry);

  return {
    id,
    steps,
    displaySteps,
    createdAt,
    updatedAt,
    revision,
    state,
    appliedAtStepCount,
    title: typeof entry.title === 'string' ? entry.title : undefined,
    notes: typeof entry.notes === 'string' ? entry.notes : naturalLanguage,
    naturalLanguage,
    supportToken,
    idxEntry,
    source,
    sourceMessageId:
      typeof entry.sourceMessageId === 'string'
        ? entry.sourceMessageId
        : typeof entry.source_message_id === 'string'
          ? entry.source_message_id
          : undefined,
    sourceMessageIndex:
      typeof entry.sourceMessageIndex === 'number'
        ? entry.sourceMessageIndex
        : typeof entry.source_message_index === 'number'
          ? entry.source_message_index
          : undefined,
    intent: typeof entry.intent === 'string' ? (entry.intent as AIPreviewEntry['intent']) : undefined,
    featureTags: Array.from(tagSet) as AIPreviewEntry['featureTags'],
    diagnostics,
    ieSuggestions,
    clarificationOptions: clarifications,
    clarifyingQuestions,
    followups,
    attachments: attachmentSummary,
    meta: (entry.meta as AIPreviewEntry['meta']) || undefined,
    previewAction: resolvedPreviewAction ?? null,
    basePreviewId,
    isPending: Boolean(entry.isPending),
    syncError: typeof entry.syncError === 'string' ? entry.syncError : undefined,
  };
};

const cloneGeneratedSteps = (steps: GeneratedStep[]): GeneratedStep[] =>
  steps.map((step) => {
    const messageKey = step.messageKey ?? step.message_key;
    const srcNode = step.srcNode ?? step.src_node ?? messageKey?.from;
    const dstNode = step.dstNode ?? step.dst_node ?? messageKey?.to;

    const clonedIeValues = step.ie_values
      ? step.ie_values.map((ie) => {
          const nodeId = ie.nodeId ?? ie['node_id'];
          return {
            ...ie,
            iePath: ie.iePath ? [...ie.iePath] : ie.iePath,
            ie_path: ie.ie_path ? [...ie.ie_path] : ie.ie_path,
            path: ie.path ? [...ie.path] : ie.path,
            nodeId,
            node_id: nodeId,
          };
        })
      : undefined;

    const { messageKey: _messageKey, message_key: _messageKeySnake, messageIdx: _messageIdx, message_idx: _messageIdxSnake, ...rest } =
      step;

    if (messageKey) {
      const clonedKey = { ...messageKey };
      return {
        ...rest,
        messageKey: clonedKey,
        message_key: clonedKey,
        messageIdx: null,
        message_idx: null,
        srcNode,
        dstNode,
        ie_values: clonedIeValues,
      };
    }

    const rawIdx = step.messageIdx ?? step.message_idx;
    const messageIdx = typeof rawIdx === 'string' ? rawIdx : '';
    return {
      ...rest,
      messageIdx,
      message_idx: messageIdx,
      srcNode,
      dstNode,
      ie_values: clonedIeValues,
    };
  });

interface MainContentProps {
    observationMode?: boolean;
    previewContent?: ReactNode;
    observationChat?: ReactNode;
    isPresentationDemo?: boolean;
    studioDraftState?: 'restoring' | 'empty' | 'editing';
    viewMode: 'build' | 'preview' | 'ai' | 'truth' | 'procedure' | 'admin';
    onModeChange?: (mode: 'build' | 'preview' | 'ai' | 'truth' | 'procedure' | 'admin') => void;
    onSaveCase?: (
        name: string,
        visibility: 'private' | 'public',
        options?: { resetConversation?: boolean; forceNew?: boolean; kind?: 'case' | 'procedure' },
    ) => Promise<void>;
    onLoadCase?: (record: CaseRecord, options?: { forkConversation?: boolean }) => boolean | void | Promise<boolean | void>;
    onNewCase?: () => boolean | void | Promise<boolean | void>;
    onImportCapture?: (draft: CaptureImportDraft) => Promise<boolean>;
    currentCaseId?: number | null;
    savedCaseRevision?: number;
    currentCaseVisibility?: 'private' | 'public';
    sequence: TestStep[];
    setSequence: Dispatch<SetStateAction<TestStep[]>>;
    walkthroughs?: Walkthrough[];
    setWalkthroughs?: Dispatch<SetStateAction<Walkthrough[]>>;
    walkthroughSource?: WalkthroughBinding;
    setWalkthroughSource?: Dispatch<SetStateAction<WalkthroughBinding | undefined>>;
    useInstanceLanes: boolean;
    setUseInstanceLanes: (use: boolean) => void;
    instanceRoleMap: InstanceRoleMapV1 | null;
    setInstanceRoleMap: (map: InstanceRoleMapV1 | null) => void;
    caseName: string;
    setCaseName: (name: string) => void;
    caseDescription: string;
    setCaseDescription: (desc: string) => void;
    conversationId: string;
    activeConversation?: ConversationSummary | null;
    onOpenConversationDrawer?: () => void;
    persistQueueHandle: ReliablePersistQueueHandle;
    onQueueSyncedChange: (handler: ((id: string) => void) | null) => void;
}

type ChatPromptSuggestion = {
    id: string;
    text: string;
};

type TraceSelectionPayload = {
    path: string[];
    pathKey?: string;
    pathIds?: string[];
    nodeId?: string;
    label: string;
    source?: PreviewSelectionSource;
    previewId?: string;
    messageStep?: MessageStep | null;
};

type PersistedPreviewResult = {
    entry: AIPreviewEntry;
    persisted: boolean;
    errorMessage?: string;
};

type ReplaceUndoSnapshot = {
  id: string;
  createdAt: string;
  sequence: TestStep[];
  selectedStepId: string | null;
  selectedProcedureInstanceId: string | null;
  caseName: string;
  caseDescription: string;
  useInstanceLanes: boolean;
  instanceRoleMap: InstanceRoleMapV1 | null;
};

type ReplaceUndoSaveState =
  | { status: 'idle' }
  | { status: 'saving' }
  | { status: 'saved'; caseId?: number; name?: string }
  | { status: 'error'; message: string };

type BuildFocusMode = 'split' | 'flow' | 'props' | 'preview';
const BUILD_SIDEBAR_WIDTH_KEY = 'fw1126.ui.build.sidebarWidth.v1';
const BUILD_PROPS_WIDTH_KEY = 'fw1126.ui.build.propsWidth.v1';
const BUILD_SIDEBAR_VISIBLE_KEY = 'fw1126.ui.build.sidebarVisible.v1';
const BUILD_PROPS_VISIBLE_KEY = 'fw1126.ui.build.propsVisible.v1';
const BUILD_FOCUS_MODE_KEY = 'fw1126.ui.build.focusMode.v1';
const ADMIN_SECTION_KEY = 'fw1126.ui.admin.section.v1';

const clampNumber = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const readStoredNumber = (key: string, fallback: number) => {
  if (typeof window === 'undefined') return fallback;
  const raw = window.localStorage.getItem(key);
  if (!raw) return fallback;
  const num = Number(raw);
  return Number.isFinite(num) ? num : fallback;
};

const readStoredBool = (key: string, fallback: boolean) => {
  if (typeof window === 'undefined') return fallback;
  const raw = window.localStorage.getItem(key);
  if (raw === null) return fallback;
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  return fallback;
};

const readStoredFocusMode = (fallback: BuildFocusMode): BuildFocusMode => {
  if (typeof window === 'undefined') return fallback;
  const raw = window.localStorage.getItem(BUILD_FOCUS_MODE_KEY);
  return raw === 'split' || raw === 'flow' || raw === 'props' || raw === 'preview' ? raw : fallback;
};

const readStoredAdminSection = (fallback: 'ai' | 'procedures' | 'settings'): 'ai' | 'procedures' | 'settings' => {
  if (typeof window === 'undefined') return fallback;
  const raw = window.localStorage.getItem(ADMIN_SECTION_KEY);
  if (raw === 'procedures') return 'procedures';
  if (raw === 'settings') return 'settings';
  return raw === 'ai' ? 'ai' : fallback;
};

export default function MainContent({
    observationMode = false,
    previewContent,
    observationChat,
    isPresentationDemo = false,
    studioDraftState = 'editing',
    viewMode, 
    onModeChange,
    onSaveCase,
    onLoadCase,
    onNewCase,
    onImportCapture,
    currentCaseId,
    savedCaseRevision,
    currentCaseVisibility,
    sequence,
    setSequence,
    walkthroughs,
    setWalkthroughs,
    walkthroughSource,
    setWalkthroughSource,
    useInstanceLanes,
    setUseInstanceLanes,
    instanceRoleMap,
    setInstanceRoleMap,
    caseName,
    setCaseName,
    caseDescription,
    setCaseDescription,
    conversationId,
    activeConversation,
    onOpenConversationDrawer,
    persistQueueHandle,
    onQueueSyncedChange,
}: MainContentProps) {
  const [selectedStepId, setSelectedStepId] = useState<string | null>(null);
  const [selectedProcedureInstanceId, setSelectedProcedureInstanceId] = useState<string | null>(null);
  const [flowNotesScope, setFlowNotesScope] = useState<{ kind: 'case' } | { kind: 'procedure'; id: string } | null>(null);
  const [activeBuildNoteId, setActiveBuildNoteId] = useState<string>();
  const flowNotesReturn = useRef<{ stepId: string | null; procedureId: string | null } | null>(null);
  const [previewNotesOpen, setPreviewNotesOpen] = useState(false);
  const previewNotesTriggerRef = useRef<HTMLButtonElement>(null);
  const procedureShelf = useProcedureShelf();
  const shelfItems = procedureShelf.items;
  const addShelfItem = procedureShelf.add;
  const removeShelfItem = procedureShelf.remove;
  const updateShelfItem = procedureShelf.update;
  const [library, setLibrary] = useState<MessageStep[]>([]);
  const [libraryError, setLibraryError] = useState<string | null>(null);
  const [libraryLoading, setLibraryLoading] = useState<boolean>(false);
  const libraryRequestIdRef = useRef(0);
  const libraryLoadTimerRef = useRef<number | null>(null);
  const [procedureLibraryOwned, setProcedureLibraryOwned] = useState<ProcedureLibraryItem[]>([]);
  const [procedureLibraryPublic, setProcedureLibraryPublic] = useState<ProcedureLibraryItem[]>([]);
  const [procedureLibraryError, setProcedureLibraryError] = useState<string | null>(null);
  const [procedureLibraryLoading, setProcedureLibraryLoading] = useState<boolean>(false);
  const [aiReviewLoadingCaseId, setAiReviewLoadingCaseId] = useState<number | null>(null);
  const [submitReviewLoadingCaseId, setSubmitReviewLoadingCaseId] = useState<number | null>(null);
  const [publicProceduresModalOpen, setPublicProceduresModalOpen] = useState(false);
  const [aiPreviewMode, setAIPreviewMode] = useState<AIPanelMode>('workspace');
  const [aiPreviewEntries, setAIPreviewEntries] = useState<AIPreviewEntry[]>([]);
  const [activePreviewId, setActivePreviewId] = useState<string | null>(null);
  const [focusedMessageId, setFocusedMessageId] = useState<string | null>(null);
  const [pendingSelectionForChat, setPendingSelectionForChat] = useState<PreviewSelection | undefined>(undefined);
  const [chatFocusMessageId, setChatFocusMessageId] = useState<string | null>(null);
  const [currentSelection, setCurrentSelection] = useState<PreviewSelection | null>(null);
  const [selectionMessageStep, setSelectionMessageStep] = useState<MessageStep | null>(null);
  const [selectionGeneratedStep, setSelectionGeneratedStep] = useState<GeneratedStep | null>(null);
  const [selectionMode, setSelectionMode] = useState<'focus' | 'manual'>('focus');
  const [focusDrivenSelection, setFocusDrivenSelection] = useState<PreviewSelection | null>(null);
  const [isSelectionDrawerHidden, setSelectionDrawerHidden] = useState<boolean>(false);
  const [latestExplanations, setLatestExplanations] = useState<AIExplanation[]>([]);
  const [chatPromptSuggestion, setChatPromptSuggestion] = useState<ChatPromptSuggestion | null>(null);
  const [traceNotice, setTraceNotice] = useState<SelectionActionNotice | null>(null);
  const [supportedMessageIdxLimit, setSupportedMessageIdxLimit] = useState<number | null>(null);
  const [replaceUndoSnapshot, setReplaceUndoSnapshot] = useState<ReplaceUndoSnapshot | null>(null);
  const [replaceUndoSaveState, setReplaceUndoSaveState] = useState<ReplaceUndoSaveState>({ status: 'idle' });
  const historyFocusTimerRef = useRef<number | null>(null);
  const pendingPreviewPayloadRef = useRef<Map<string, AIPreviewEntry>>(new Map());
  const traceNoticeTimerRef = useRef<number | null>(null);
  const [recentSelections, setRecentSelections] = useState<PreviewSelection[]>([]);
  const { token, user, isAuthenticated } = useAuth();
  const caseActionsRef = useRef<CaseActionsMenuHandle>(null);
  const { confirm } = useConfirm();
  const [snapshotNameDialogOpen, setSnapshotNameDialogOpen] = useState(false);
  const [snapshotNameDraft, setSnapshotNameDraft] = useState('');
  const [snapshotNameError, setSnapshotNameError] = useState<string | null>(null);
  const snapshotNameResolveRef = useRef<null | ((value: string | null) => void)>(null);

  const [buildFocusMode, setBuildFocusMode] = useState<BuildFocusMode>(() => readStoredFocusMode('split'));
  const [sidebarVisible, setSidebarVisible] = useState<boolean>(() => readStoredBool(BUILD_SIDEBAR_VISIBLE_KEY, true));
  const [propsVisible, setPropsVisible] = useState<boolean>(() => readStoredBool(BUILD_PROPS_VISIBLE_KEY, true));
  const [sidebarWidth, setSidebarWidth] = useState<number>(() => readStoredNumber(BUILD_SIDEBAR_WIDTH_KEY, 288));
  const [propsWidth, setPropsWidth] = useState<number>(() => readStoredNumber(BUILD_PROPS_WIDTH_KEY, 450));
  const [resizingPanel, setResizingPanel] = useState<null | 'sidebar' | 'props' | 'draft-editor'>(null);
  const resizeStartRef = useRef<{ startX: number; startWidth: number } | null>(null);
  const resizePointerIdRef = useRef<number | null>(null);
  const buildWorkspaceRef = useRef<HTMLDivElement>(null);
  const [buildWorkspaceWidth, setBuildWorkspaceWidth] = useState(0);
  const [draftPreviewExpanded, setDraftPreviewExpanded] = useState(false);
  const expandDraftTriggerRef = useRef<HTMLButtonElement>(null);
  const returnToEditingRef = useRef<HTMLButtonElement>(null);
  const draftEditorFocusRef = useRef<HTMLElement | null>(null);
  const draftEditorMaxWidth = Math.max(320, Math.min(720, Math.floor((buildWorkspaceWidth - 12) / 2)));
  const draftEditorWidth = clampNumber(propsWidth, 320, buildWorkspaceWidth > 0 ? draftEditorMaxWidth : 720);
  const [isLibraryDrawerOpen, setLibraryDrawerOpen] = useState(false);
  const [isPropsDrawerOpen, setPropsDrawerOpen] = useState(false);
  const draftPreviewReturn = useRef<{ drawerOpen: boolean; focus: HTMLElement | null } | null>(null);
  const [isLayoutMenuOpen, setLayoutMenuOpen] = useState(false);
  const layoutMenuId = useId();
  const layoutMenuRootRef = useRef<HTMLDivElement | null>(null);
  const layoutMenuRef = useRef<HTMLDivElement | null>(null);
  const layoutMenuTriggerRef = useRef<HTMLButtonElement | null>(null);
  const [adminSection, setAdminSection] = useState<'ai' | 'procedures' | 'settings'>(() => readStoredAdminSection('ai'));
  const isReadOnly = !token;
  const { edit: editSequence, editStep, editWalkthroughs, undo: undoFlow, redo: redoFlow, clear: clearFlowHistory,
    breakCoalescing, canUndo, canRedo } = useBuildFlowHistory(sequence, setSequence, conversationId, walkthroughs, setWalkthroughs);
  const [draftWalkthrough, setDraftWalkthrough] = useState<WalkthroughSelection>();
  const [draftWalkthroughInspection, setDraftWalkthroughInspection] = useState<WalkthroughReadingEntry>();
  const draftWalkthroughHost = useRef<HTMLDivElement>(null);
  const draftWalkthroughView = useRef<PreviewReadingViewHandle>(null);
  const draftWalkthroughOrigin = useRef<PreviewReadingView | null>(null);
  const draftWalkthroughRevision = useRef(0);
  const [draftWalkthroughRestore, setDraftWalkthroughRestore] = useState<PreviewReadingRestore>();
  const draftGuide = walkthroughs?.find(guide => guide.id === draftWalkthrough?.id);
  const draftWalkthroughContext = useMemo<WalkthroughContext>(() => ({
    caseId: walkthroughSource?.caseId ?? conversationId,
    revision: walkthroughSource?.revision ?? 'draft',
    recordings: [{ id: walkthroughSource?.recordingId, steps: sequence }],
  }), [conversationId, sequence, walkthroughSource]);
  const proposalDraft = useRef({ context: draftWalkthroughContext, source: walkthroughSource, token, walkthroughs });
  proposalDraft.current = { context: draftWalkthroughContext, source: walkthroughSource, token, walkthroughs };
  const rebindWalkthroughSource = async () => {
    const previous = proposalDraft.current;
    const { source, token } = previous;
    if (!source || !token || !setWalkthroughSource) return;
    const response = await fetch('/api/cases/' + encodeURIComponent(source.caseId), {
      headers: { Authorization: 'Bearer ' + token }, cache: 'no-store',
    });
    const item: unknown = response.ok ? await response.json() : undefined;
    if (!isPublicCase(item) || !item.walkthroughs?.revision || item.id !== source.caseId) {
      throw new Error('The source recording is unavailable.');
    }
    const revision = item.walkthroughs.revision;
    if (revision === source.revision) return 'The recording binding is current.';
    const latest = publicWalkthroughContext(item, revision);
    if (!canRebindWalkthroughSource(previous.context, latest, source.recordingId, previous.walkthroughs ?? [])) {
      throw new Error('The recording or walkthrough evidence changed. Review the targets against the latest recording.');
    }
    if (!(await confirm({ title: 'Update recording binding?',
      description: 'The latest revision contains the same recording and the evidence linked by this draft.',
      confirmText: 'Update binding', cancelText: 'Cancel' }))) return;
    const current = proposalDraft.current;
    if (current.token !== token || current.source !== source || current.context !== previous.context
      || current.walkthroughs !== previous.walkthroughs) throw new Error('The draft changed while checking the binding.');
    setWalkthroughSource({ ...source, revision });
    return 'Recording binding updated.';
  };
  const importWalkthroughProposal = async (file: File) => {
    const previous = proposalDraft.current;
    const { source } = previous;
    if (!source || !previous.token) throw new Error('Open a signed-in recording draft before importing a proposal.');
    const response = await fetch('/api/cases/' + encodeURIComponent(source.caseId), {
      headers: { Authorization: 'Bearer ' + previous.token }, cache: 'no-store',
    });
    const item: unknown = response.ok ? await response.json() : undefined;
    if (!isPublicCase(item) || item.walkthroughs?.revision !== source.revision) {
      throw new Error('The proposal recording is unavailable or has a newer revision.');
    }
    let data: unknown;
    try {
      data = JSON.parse(await file.text());
    } catch {
      throw new Error('Invalid walkthrough proposal JSON.');
    }
    const latest = proposalDraft.current;
    if (latest.source !== source || latest.token !== previous.token || latest.context !== previous.context) {
      throw new Error('The draft changed while checking the proposal.');
    }
    const current = validateWalkthroughProposal(publicWalkthroughContext(item, source.revision), data);
    if ('error' in current) throw new Error(current.error);
    const draft = validateWalkthroughProposal(latest.context, data);
    if ('error' in draft) throw new Error(draft.error);
    const id = crypto.randomUUID();
    editWalkthroughs(current => [...current, { ...draft.guide, id }]);
    return id;
  };
  const draftGuidePages = useMemo(() => draftGuide ? resolveWalkthrough(draftWalkthroughContext, draftGuide) : [],
    [draftWalkthroughContext, draftGuide]);
  const draftGuidePage = draftGuidePages.find(page => page.step.id === draftWalkthrough?.stepId);
  const draftFocusEntry = useMemo(() => draftGuidePage?.focus && walkthroughReadingEntry(draftGuidePage.focus, false, 0), [draftGuidePage]);
  const startDraftWalkthrough = (id: string) => {
    const guide = walkthroughs?.find(item => item.id === id);
    if (!guide?.steps.length) return;
    draftWalkthroughOrigin.current = draftWalkthroughView.current?.capture() ?? null;
    setDraftWalkthroughInspection(undefined);
    setDraftWalkthrough({ id, stepId: guide.steps[0].id });
  };
  const inspectDraftWalkthrough = (target: ResolvedWalkthroughTarget) =>
    setDraftWalkthroughInspection(walkthroughReadingEntry(target, true, ++draftWalkthroughRevision.current));
  const closeDraftWalkthrough = () => {
    setDraftWalkthrough(undefined);
    setDraftWalkthroughInspection(undefined);
    const view = draftWalkthroughOrigin.current;
    draftWalkthroughOrigin.current = null;
    if (view) setDraftWalkthroughRestore({ view,
      getFocus: () => draftWalkthroughHost.current?.querySelector<HTMLElement>('[data-walkthrough-launch]') ?? null });
  };
  useEffect(() => {
    setDraftWalkthrough(undefined);
    setDraftWalkthroughInspection(undefined);
    draftWalkthroughOrigin.current = null;
  }, [conversationId]);

  useEffect(() => {
    if (viewMode !== 'build') return;
    const handleHistoryKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.altKey || !(event.ctrlKey || event.metaKey)) return;
      const target = event.target;
      if (target instanceof HTMLElement && target.closest('input, textarea, select, [contenteditable="true"], [role="textbox"], [role="dialog"]')) return;
      const key = event.key.toLowerCase();
      if (key === 'z' && !event.shiftKey && canUndo) {
        event.preventDefault();
        undoFlow();
      } else if (((key === 'z' && event.shiftKey) || key === 'y') && canRedo) {
        event.preventDefault();
        redoFlow();
      }
    };
    window.addEventListener('keydown', handleHistoryKey);
    return () => window.removeEventListener('keydown', handleHistoryKey);
  }, [canRedo, canUndo, redoFlow, undoFlow, viewMode]);
  useEffect(breakCoalescing, [breakCoalescing, selectedStepId, selectedProcedureInstanceId, viewMode]);
  const currentPreviewEntry = useMemo(() => {
      if (!aiPreviewEntries.length) return null;
      if (activePreviewId) {
          const byId = aiPreviewEntries.find((entry) => entry.id === activePreviewId);
          if (byId) return byId;
      }
      return aiPreviewEntries[aiPreviewEntries.length - 1];
  }, [aiPreviewEntries, activePreviewId]);
  
  useEffect(() => {
      return () => {
           clearWindowTimeoutRef(historyFocusTimerRef);
           clearWindowTimeoutRef(traceNoticeTimerRef);
      };
  }, []);

  const applyTraceNotice = useCallback((notice: SelectionActionNotice | string | null) => {
      if (traceNoticeTimerRef.current) {
          window.clearTimeout(traceNoticeTimerRef.current);
          traceNoticeTimerRef.current = null;
      }
      if (!notice) {
          setTraceNotice(null);
          return;
      }
      const normalized: SelectionActionNotice =
          typeof notice === 'string'
              ? { id: `trace-notice-${Date.now()}`, message: notice, tone: 'warning', sticky: false }
              : {
                    id: notice.id ?? `trace-notice-${Date.now()}`,
                    message: notice.message,
                    tone: notice.tone ?? 'info',
                    sticky: notice.sticky ?? false,
                };
      setTraceNotice(normalized);
      if (!normalized.sticky) {
          traceNoticeTimerRef.current = window.setTimeout(() => {
              setTraceNotice(null);
              traceNoticeTimerRef.current = null;
          }, 6000);
      }
  }, []);

  const handleDismissReplaceUndo = useCallback(() => {
    setReplaceUndoSnapshot(null);
    setReplaceUndoSaveState({ status: 'idle' });
  }, []);

  const handleUndoReplace = useCallback(() => {
    if (!replaceUndoSnapshot) return;
    clearFlowHistory();
    setSequence(replaceUndoSnapshot.sequence);
    setInstanceRoleMap(replaceUndoSnapshot.instanceRoleMap);
    setSelectedStepId(replaceUndoSnapshot.selectedStepId);
    setSelectedProcedureInstanceId(replaceUndoSnapshot.selectedProcedureInstanceId);
    handleDismissReplaceUndo();
  }, [clearFlowHistory, handleDismissReplaceUndo, replaceUndoSnapshot, setInstanceRoleMap, setSequence]);

  const closeSnapshotNameDialog = useCallback((value: string | null) => {
    setSnapshotNameDialogOpen(false);
    const resolve = snapshotNameResolveRef.current;
    snapshotNameResolveRef.current = null;
    resolve?.(value);
  }, []);

  const requestSnapshotName = useCallback((defaultName: string) => {
    if (typeof window === 'undefined') return Promise.resolve(defaultName);
    return new Promise<string | null>((resolve) => {
      snapshotNameResolveRef.current = resolve;
      setSnapshotNameDraft(defaultName);
      setSnapshotNameError(null);
      setSnapshotNameDialogOpen(true);
    });
  }, []);

  const cancelSnapshotName = useCallback(() => closeSnapshotNameDialog(null), [closeSnapshotNameDialog]);
  const snapshotNameDialogRef = useFocusTrap<HTMLDivElement>(snapshotNameDialogOpen, cancelSnapshotName);

  const confirmSnapshotName = useCallback(() => {
    const trimmed = snapshotNameDraft.trim();
    if (!trimmed) {
      setSnapshotNameError('Name is required.');
      return;
    }
    closeSnapshotNameDialog(trimmed.slice(0, 90));
  }, [closeSnapshotNameDialog, snapshotNameDraft]);

  const handleSaveReplaceSnapshot = useCallback(async () => {
    if (!replaceUndoSnapshot) return;
    if (!token) {
      setReplaceUndoSaveState({ status: 'error', message: 'Sign in required to save a snapshot case.' });
      return;
    }
    if (replaceUndoSaveState.status === 'saving') return;

    const baseName = (replaceUndoSnapshot.caseName || 'Untitled Case').trim() || 'Untitled Case';
    const ts = new Date(replaceUndoSnapshot.createdAt || Date.now());
    const stamp = `${ts.getFullYear()}-${String(ts.getMonth() + 1).padStart(2, '0')}-${String(ts.getDate()).padStart(2, '0')} ${String(
      ts.getHours(),
    ).padStart(2, '0')}-${String(ts.getMinutes()).padStart(2, '0')}-${String(ts.getSeconds()).padStart(2, '0')}`;
    const defaultName = `${baseName} (snapshot ${stamp})`.slice(0, 90);
    const chosenName = (await requestSnapshotName(defaultName))?.trim();
    if (!chosenName) return;

    setReplaceUndoSaveState({ status: 'saving' });
    try {
      const res = await fetch('/api/cases', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          name: chosenName,
          visibility: 'private',
          content: {
            sequence: replaceUndoSnapshot.sequence,
            useInstanceLanes: replaceUndoSnapshot.useInstanceLanes,
            instanceRoleMap: replaceUndoSnapshot.instanceRoleMap,
            description: replaceUndoSnapshot.caseDescription,
          },
        }),
      });
      const data: unknown = await res.json().catch(() => null);
      const payload = data && typeof data === 'object' && !Array.isArray(data) ? (data as Record<string, unknown>) : null;
      if (!res.ok) {
        const message = (payload && typeof payload.message === 'string' && payload.message) || `HTTP ${res.status}`;
        throw new Error(message);
      }
      const caseId = typeof payload?.id === 'number' ? payload.id : undefined;
      setReplaceUndoSaveState({ status: 'saved', caseId, name: chosenName });
    } catch (error: unknown) {
      const message =
        typeof error === 'string'
          ? error
          : error instanceof Error
            ? error.message
            : 'Failed to save snapshot.';
      setReplaceUndoSaveState({ status: 'error', message });
    }
  }, [replaceUndoSaveState.status, replaceUndoSnapshot, requestSnapshotName, token]);

  const replaceUndoBanner = replaceUndoSnapshot ? (
    <div className="flex items-center justify-between gap-3 border-b border-amber-200 bg-amber-50 px-4 py-2 text-xs text-amber-800">
      <div className="min-w-0">
        <div className="font-medium">Current flow was replaced by an AI draft.</div>
        {replaceUndoSaveState.status === 'saved' && (
          <div className="text-[11px] text-emerald-700">
            Saved snapshot{replaceUndoSaveState.caseId ? ` as case #${replaceUndoSaveState.caseId}` : ''}.
          </div>
        )}
        {replaceUndoSaveState.status === 'error' && (
          <div className="text-[11px] text-red-700">{replaceUndoSaveState.message}</div>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-2">
        <button
          type="button"
          onClick={handleUndoReplace}
          className="rounded border border-amber-300 bg-white/80 px-2 py-1 text-[11px] font-semibold text-amber-800 hover:bg-white"
        >
          Undo
        </button>
        <button
          type="button"
          onClick={handleSaveReplaceSnapshot}
          disabled={!token || replaceUndoSaveState.status === 'saving' || replaceUndoSaveState.status === 'saved'}
          className="rounded border border-amber-300 bg-white/80 px-2 py-1 text-[11px] font-semibold text-amber-800 hover:bg-white disabled:cursor-not-allowed disabled:opacity-60"
          title={!token ? 'Sign in required' : 'Save the pre-replace workspace as a new private case'}
        >
          {replaceUndoSaveState.status === 'saving' ? 'Saving…' : 'Save snapshot'}
        </button>
        <button
          type="button"
          onClick={handleDismissReplaceUndo}
          className="text-[11px] font-medium text-amber-800 underline-offset-2 hover:underline"
        >
          Dismiss
        </button>
      </div>
    </div>
  ) : null;

  const recordRecentSelection = useCallback(
      (selection: PreviewSelection, opts?: { mode?: 'focus' | 'manual' }) => {
          // Store only manual selections or trace selections.
          const first = selection.items?.[0];
          const shouldStore = opts?.mode === 'manual' || first?.kind === 'ie_trace';
          if (!shouldStore) return;
          setRecentSelections((prev) => {
              const deduped = prev.filter((item) => item.id !== selection.id);
              return [selection, ...deduped].slice(0, 5);
          });
      },
      [],
  );

  const buildIEOverridesFromMessageStep = useCallback((step: MessageStep) => {
    type Entry = { value?: string | number | boolean; path: string[]; node_id?: string };
    const allEntries: Entry[] = [];
    const userEntries: Entry[] = [];
    const aiEntries: Entry[] = [];
    let hasTrackedDefaults = false;

    const walk = (nodes: unknown, prefix: string[] = []) => {
      if (!Array.isArray(nodes)) return;
      nodes.forEach((node) => {
        if (!node || typeof node !== 'object') return;
        const typed = node as { type?: unknown; label?: unknown; id?: unknown; children?: unknown; value?: unknown; displayValue?: unknown; valueSource?: unknown };
        const label = typeof typed.label === 'string' ? typed.label : '';
        const path = label ? [...prefix, label] : [...prefix];
        if (typed.type === 'container') {
          walk(typed.children, path);
          return;
        }
        if (typed.type !== 'leaf') return;
        const value = (typed.displayValue ?? typed.value) as Entry['value'];
        const entry: Entry = {
          value,
          path,
          node_id: typeof typed.id === 'string' ? typed.id : undefined,
        };
        allEntries.push(entry);
        const source = typeof typed.valueSource === 'string' ? typed.valueSource : undefined;
        if (source === 'default') {
          hasTrackedDefaults = true;
        } else if (source === 'user') {
          userEntries.push(entry);
        } else if (source === 'ai') {
          aiEntries.push(entry);
        }
      });
    };

    walk(step.mandatoryIEs, []);
    walk(step.optionalIEs, []);

    if (!hasTrackedDefaults) {
      return { mode: 'legacy' as const, legacy: buildIEOverrideLookup(allEntries), user: null, ai: null };
    }
    return {
      mode: 'tracked' as const,
      legacy: null,
      user: buildIEOverrideLookup(userEntries),
      ai: buildIEOverrideLookup(aiEntries),
    };
  }, []);

  const refreshMessageStepFromTruth = useCallback(
    (
      step: MessageStep,
      nextLibrary: MessageStep[],
      opts?: { preserveStepSummary?: boolean; preserveEnabled?: boolean },
    ): MessageStep => {
      const messageId = step.messageId || step.id;
      if (!messageId) return step;
      const template = nextLibrary.find((msg) => msg.id === messageId || Boolean(msg.aliases?.includes(messageId)));
      if (!template) return step;

      const cloned: MessageStep = JSON.parse(JSON.stringify(template));
      const templateHasIEs = Boolean((cloned.mandatoryIEs?.length || 0) + (cloned.optionalIEs?.length || 0));
      const stepHasIEs = Boolean((step.mandatoryIEs?.length || 0) + (step.optionalIEs?.length || 0));
      if (!templateHasIEs && stepHasIEs) {
        // Index-only library entries intentionally omit IE templates; never wipe already-loaded step IEs.
        cloned.mandatoryIEs = JSON.parse(JSON.stringify(step.mandatoryIEs || []));
        cloned.optionalIEs = JSON.parse(JSON.stringify(step.optionalIEs || []));
        cloned.ieLoadState = 'ready';
        cloned.ieLoadError = undefined;
      } else if (!templateHasIEs) {
        cloned.ieLoadState = 'unloaded';
      }
      const overrides = buildIEOverridesFromMessageStep(step);
      const isStubLike =
        step.docStatus === 'stub' ||
        step.docStatus === 'stub_invalid' ||
        step.librarySource === 'ai_stub' ||
        Boolean(step.comment && step.comment.includes('AI stub message'));
      if (overrides.mode === 'legacy') {
        if (overrides.legacy) {
          cloned.mandatoryIEs = applyOverridesToNodes(cloned.mandatoryIEs, overrides.legacy);
          cloned.optionalIEs = applyOverridesToNodes(cloned.optionalIEs, overrides.legacy);
        } else if (isStubLike) {
          // Stub refresh is effectively a "new defaults" pull; enable tracking so future refreshes can be selective.
          cloned.mandatoryIEs = markDefaultValueSource(cloned.mandatoryIEs);
          cloned.optionalIEs = markDefaultValueSource(cloned.optionalIEs);
        }
      } else {
        cloned.mandatoryIEs = markDefaultValueSource(cloned.mandatoryIEs);
        cloned.optionalIEs = markDefaultValueSource(cloned.optionalIEs);
        if (overrides.ai) {
          cloned.mandatoryIEs = applyOverridesToNodes(cloned.mandatoryIEs, overrides.ai, [], 'ai');
          cloned.optionalIEs = applyOverridesToNodes(cloned.optionalIEs, overrides.ai, [], 'ai');
        }
        if (overrides.user) {
          cloned.mandatoryIEs = applyOverridesToNodes(cloned.mandatoryIEs, overrides.user, [], 'user');
          cloned.optionalIEs = applyOverridesToNodes(cloned.optionalIEs, overrides.user, [], 'user');
        }
      }

      const preserveSummary = opts?.preserveStepSummary !== false;
      const preserveEnabled = opts?.preserveEnabled !== false;

      const nextSummary = preserveSummary && step.summary ? step.summary : cloned.summary;
      const stepComment = (step.comment || '').trim();
      const stepSummary = (step.summary || '').trim();
      const clonedComment = (cloned.comment || '').trim();
      const clonedSummary = (cloned.summary || '').trim();
      const looksLikeIndexPlaceholder = Boolean(stepSummary && stepComment && stepComment === stepSummary);
      const truthHasRicherComment = Boolean(clonedComment && (!clonedSummary || clonedComment !== clonedSummary));
      const shouldPreferTruthComment =
        !stepComment ||
        Boolean(step.comment && step.comment.includes('AI stub message')) ||
        (looksLikeIndexPlaceholder && truthHasRicherComment);
      const nextComment = shouldPreferTruthComment ? cloned.comment : step.comment ?? cloned.comment;

      return {
        ...cloned,
        id: step.id,
        stepNumber: step.stepNumber,
        messageId: step.messageId || cloned.id,
        source: step.source || cloned.source,
        target: step.target || cloned.target,
        direction: step.direction || cloned.direction,
        isEnabled: preserveEnabled ? step.isEnabled : cloned.isEnabled,
        styleVariant: step.styleVariant ?? cloned.styleVariant,
        summary: nextSummary,
        comment: nextComment,
        description: step.description ?? cloned.description,
        steps: step.steps ?? cloned.steps,
        gNodeB: step.gNodeB ?? cloned.gNodeB,
        amf: step.amf ?? cloned.amf,
        ue: step.ue ?? cloned.ue,
        from_role: step.from_role ?? cloned.from_role,
        to_role: step.to_role ?? cloned.to_role,
      };
    },
    [buildIEOverridesFromMessageStep],
  );

  const refreshSequenceStubsFromTruth = useCallback(
    (prev: TestStep[], nextLibrary: MessageStep[]) =>
      prev.map((step) => {
        if (step.type !== 'message') return step;
        const msgStep = step as MessageStep;
        if (!isStubMessageStep(msgStep)) return msgStep;
        return refreshMessageStepFromTruth(msgStep, nextLibrary);
      }),
    [refreshMessageStepFromTruth],
  );

  const performLibraryLoad = useCallback(async () => {
      const requestId = ++libraryRequestIdRef.current;
      setLibraryLoading(true);
      try {
          const msgs = await loadMessageLibraryIndex();
          if (libraryRequestIdRef.current !== requestId) return;
          setLibrary(msgs);
          setSequence((prev) => {
            const hasStub = prev.some((step) =>
              step.type === 'message' ? isStubMessageStep(step as MessageStep) : false,
            );
            return hasStub ? refreshSequenceStubsFromTruth(prev, msgs) : prev;
          });
          setLibraryError(null);
      } catch (error: unknown) {
          if (libraryRequestIdRef.current !== requestId) return;
          const message =
              typeof error === 'string'
                  ? error
                  : error instanceof Error
                      ? error.message
                      : error && typeof error === 'object' && 'message' in error && typeof (error as { message: unknown }).message === 'string'
                          ? (error as { message: string }).message
                          : 'Failed to load the signaling library';
          setLibrary([]);
          setLibraryError(typeof message === 'string' ? message : 'Failed to load the signaling library');
      } finally {
          if (libraryRequestIdRef.current === requestId) {
              setLibraryLoading(false);
          }
      }
  }, [refreshSequenceStubsFromTruth, setSequence]);

  const scheduleLibraryLoad = useCallback(() => {
    if (libraryLoadTimerRef.current !== null) return;
    setLibraryLoading(true);
    const run = () => {
      libraryLoadTimerRef.current = null;
      void performLibraryLoad();
    };
    if (typeof window === 'undefined') {
      void performLibraryLoad();
      return;
    }
    if (typeof window.requestIdleCallback === 'function' && typeof window.cancelIdleCallback === 'function') {
      libraryLoadTimerRef.current = window.requestIdleCallback(run, { timeout: 200 });
      return;
    }
    libraryLoadTimerRef.current = window.setTimeout(run, 0);
  }, [performLibraryLoad]);

  const ensureMessageDetailLoaded = useCallback(
    async (messageId: string): Promise<MessageStep | null> => {
      const mid = String(messageId || '').trim();
      if (!mid) return null;
      // Mark the library entry as loading if we still have the index-only placeholder.
      setLibrary((prev) =>
        prev.map((item) =>
          item.id === mid && item.ieLoadState !== 'ready'
            ? { ...item, ieLoadState: 'loading', ieLoadError: undefined }
            : item,
        ),
      );
      // Mark any sequence steps using this message as loading (avoid "empty IE" confusion).
      setSequence((prev) =>
        prev.map((step) => {
          if (step.type !== 'message') return step;
          const msgStep = step as MessageStep;
          const stepMid = String(msgStep.messageId || msgStep.id || '').trim();
          if (!stepMid || stepMid !== mid) return msgStep;
          if (msgStep.ieLoadState === 'ready') return msgStep;
          return { ...msgStep, ieLoadState: 'loading', ieLoadError: undefined };
        }),
      );
      try {
        const detail = await loadMessageDetail(mid);
        // Merge the full detail back into the library (for future inserts/search).
        setLibrary((prev) => prev.map((item) => (item.id === mid ? { ...detail } : item)));
        // Hydrate any steps that still have no IEs (do not overwrite edited steps).
        setSequence((prev) =>
          prev.map((step) => {
            if (step.type !== 'message') return step;
            const msgStep = step as MessageStep;
            const stepMid = String(msgStep.messageId || msgStep.id || '').trim();
            if (!stepMid || stepMid !== mid) return msgStep;
            const hasIEs = Boolean((msgStep.mandatoryIEs?.length || 0) + (msgStep.optionalIEs?.length || 0));
            const stepSummary = (msgStep.summary || '').trim();
            const stepComment = (msgStep.comment || '').trim();
            const detailSummary = (detail.summary || '').trim();
            const detailComment = (detail.comment || '').trim();
            const looksLikeIndexPlaceholder = Boolean(stepSummary && stepComment && stepComment === stepSummary);
            const truthHasRicherComment = Boolean(detailComment && (!detailSummary || detailComment !== detailSummary));
            const nextComment = (() => {
              if (!stepComment) return detail.comment;
              if (looksLikeIndexPlaceholder && truthHasRicherComment) return detail.comment;
              return msgStep.comment ?? detail.comment;
            })();

            return {
              ...msgStep,
              ...(hasIEs
                ? {}
                : {
                    mandatoryIEs: markDefaultValueSource(JSON.parse(JSON.stringify(detail.mandatoryIEs || []))),
                    optionalIEs: markDefaultValueSource(JSON.parse(JSON.stringify(detail.optionalIEs || []))),
                  }),
              summary: msgStep.summary ?? detail.summary,
              comment: nextComment,
              description: msgStep.description ?? detail.description,
              steps: msgStep.steps ?? detail.steps,
              roleset: msgStep.roleset?.length ? msgStep.roleset : detail.roleset,
              from_role: msgStep.from_role ?? detail.from_role,
              to_role: msgStep.to_role ?? detail.to_role,
              ieLoadState: 'ready',
              ieLoadError: undefined,
            };
          }),
        );
        return detail;
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : typeof err === 'string' ? err : 'Failed to load message IE templates.';
        setLibrary((prev) =>
          prev.map((item) => (item.id === mid ? { ...item, ieLoadState: 'error', ieLoadError: message } : item)),
        );
        setSequence((prev) =>
          prev.map((step) => {
            if (step.type !== 'message') return step;
            const msgStep = step as MessageStep;
            const stepMid = String(msgStep.messageId || msgStep.id || '').trim();
            if (!stepMid || stepMid !== mid) return msgStep;
            return { ...msgStep, ieLoadState: 'error', ieLoadError: message };
          }),
        );
        return null;
      }
    },
    [setLibrary, setSequence],
  );

  const handleReloadLibrary = useCallback(async () => {
      clearMessageLibraryCache();
      await performLibraryLoad();
  }, [performLibraryLoad]);

  const cancelScheduledLibraryLoad = useCallback(() => {
    const timer = libraryLoadTimerRef.current;
    if (timer === null) return;
    libraryLoadTimerRef.current = null;
    if (typeof window.requestIdleCallback === 'function' && typeof window.cancelIdleCallback === 'function') {
      window.cancelIdleCallback(timer);
    } else {
      window.clearTimeout(timer);
    }
  }, []);

  useEffect(() => {
    scheduleLibraryLoad();
    return cancelScheduledLibraryLoad;
  }, [scheduleLibraryLoad, cancelScheduledLibraryLoad]);

  useEffect(() => {
    if (viewMode !== 'truth' || libraryLoadTimerRef.current === null) return;
    cancelScheduledLibraryLoad();
    void performLibraryLoad();
  }, [viewMode, cancelScheduledLibraryLoad, performLibraryLoad]);

  // On-demand IE hydration for the currently selected message step.
  useEffect(() => {
    if (!selectedStepId) return;
    const selected = sequence.find((step) => step.id === selectedStepId) || null;
    if (!selected || selected.type !== 'message') return;
    const msgStep = selected as MessageStep;
    const mid = messageDetailRequestId(msgStep);
    if (!mid) return;
    const hasIEs = Boolean((msgStep.mandatoryIEs?.length || 0) + (msgStep.optionalIEs?.length || 0));
    const summary = (msgStep.summary || '').trim();
    const comment = (msgStep.comment || '').trim();
    const looksLikeIndexPlaceholder = Boolean(summary && comment && comment === summary);
    const needsTruthMetadata = !comment || looksLikeIndexPlaceholder || !(msgStep.description || '').trim() || !(msgStep.steps || '').trim();
    if (hasIEs && !needsTruthMetadata) return;
    if (msgStep.ieLoadState === 'loading' || msgStep.ieLoadState === 'error') return;
    void ensureMessageDetailLoaded(mid);
  }, [ensureMessageDetailLoaded, selectedStepId, sequence]);

  // When the selection drawer wants to show IE details, ensure the underlying message detail is loaded.
  useEffect(() => {
    if (!selectionMessageStep) return;
    const src = selectionMessageStep.librarySource;
    if (src !== 'core' && src !== 'ai') return;
    const hasIEs = Boolean(
      (selectionMessageStep.mandatoryIEs?.length || 0) + (selectionMessageStep.optionalIEs?.length || 0),
    );
    const summary = (selectionMessageStep.summary || '').trim();
    const comment = (selectionMessageStep.comment || '').trim();
    const looksLikeIndexPlaceholder = Boolean(summary && comment && comment === summary);
    const needsTruthMetadata =
      !comment || looksLikeIndexPlaceholder || !(selectionMessageStep.description || '').trim() || !(selectionMessageStep.steps || '').trim();
    if (hasIEs && !needsTruthMetadata) return;
    if (selectionMessageStep.ieLoadState === 'loading' || selectionMessageStep.ieLoadState === 'error') return;
    const mid = messageDetailRequestId(selectionMessageStep);
    if (!mid) return;
    void ensureMessageDetailLoaded(mid);
  }, [ensureMessageDetailLoaded, selectionMessageStep]);

  const parseProcedureFromCaseRecord = useCallback((record: CaseRecord): ProcedureLibraryItem | null => {
    if (!record || typeof record !== 'object') return null;
    const raw = record.content;
    if (!raw) return null;
    let parsed: unknown;
    try {
      parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    } catch {
      return null;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const obj = parsed as Record<string, unknown>;
    const meta = obj.meta;
    const metaObj = meta && typeof meta === 'object' && !Array.isArray(meta) ? (meta as Record<string, unknown>) : {};
    const kind = metaObj.kind;
    if (kind !== 'procedure') return null;
    const seq = obj.sequence;
    if (!Array.isArray(seq)) return null;
    const steps = seq as TestStep[];
    const isPublic = Boolean(record.is_public);
    const aiReview = metaObj.aiReview;
    const aiReviewAt = typeof metaObj.aiReviewAt === 'string' ? metaObj.aiReviewAt : undefined;
    const reviewStatus = typeof metaObj.reviewStatus === 'string' ? metaObj.reviewStatus : undefined;
    return {
      caseId: record.id,
      title: record.name || `Case ${record.id}`,
      steps,
      source: isPublic ? 'public' : 'custom',
      isPublic,
      ownerEmail: record.owner?.email,
      updatedAt: record.updated_at,
      aiReview: aiReview && typeof aiReview === 'object' && !Array.isArray(aiReview) ? (aiReview as ProcedureLibraryItem['aiReview']) : undefined,
      aiReviewAt,
      reviewStatus,
    };
  }, []);

  const refreshProcedureLibrary = useCallback(async () => {
    if (!token) {
      setProcedureLibraryOwned([]);
      setProcedureLibraryPublic([]);
      setProcedureLibraryError(null);
      setProcedureLibraryLoading(false);
      return;
    }
    setProcedureLibraryLoading(true);
    setProcedureLibraryError(null);
    try {
      const res = await fetch('/api/cases', { headers: { Authorization: `Bearer ${token}` } });
      const data = (await res.json()) as CasesResponse & { message?: string };
      if (!res.ok) {
        throw new Error(data?.message || 'Failed to load cases');
      }
      const owned = (data.owned || [])
        .map(parseProcedureFromCaseRecord)
        .filter((item): item is ProcedureLibraryItem => Boolean(item));
      const publicItems = (data.public || [])
        .map(parseProcedureFromCaseRecord)
        .filter((item): item is ProcedureLibraryItem => Boolean(item));
      setProcedureLibraryOwned(owned);
      setProcedureLibraryPublic(publicItems);
    } catch (error: unknown) {
      const message =
        typeof error === 'string'
          ? error
          : error instanceof Error
            ? error.message
            : error && typeof error === 'object' && 'message' in error && typeof (error as { message: unknown }).message === 'string'
              ? (error as { message: string }).message
              : 'Failed to load procedure library';
      setProcedureLibraryOwned([]);
      setProcedureLibraryPublic([]);
      setProcedureLibraryError(message);
    } finally {
      setProcedureLibraryLoading(false);
    }
  }, [parseProcedureFromCaseRecord, token]);

  useEffect(() => {
    void refreshProcedureLibrary();
  }, [refreshProcedureLibrary]);

  const handleAIReviewLibraryProcedure = useCallback(
    async (caseId: number) => {
      if (!token) {
        applyTraceNotice({ message: 'Sign in required to run AI review.', tone: 'warning' });
        return;
      }
      if (!caseId || !Number.isFinite(caseId)) return;
      setAiReviewLoadingCaseId(caseId);
      try {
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
              : data && typeof data === 'object' && 'error' in data && typeof (data as { error: unknown }).error === 'string'
                ? (data as { error: string }).error
                : 'Failed to run AI review';
          throw new Error(message);
        }
        const review =
          data && typeof data === 'object' && 'review' in data && typeof (data as { review: unknown }).review === 'object'
            ? ((data as { review: unknown }).review as { verdict?: unknown; score?: unknown; summary?: unknown })
            : null;
        const verdict = typeof review?.verdict === 'string' ? review.verdict : 'unknown';
        const score = typeof review?.score === 'number' && Number.isFinite(review.score) ? Math.round(review.score) : null;
        const summary = typeof review?.summary === 'string' ? review.summary : '';
        applyTraceNotice({
          message: `AI review: ${verdict}${score !== null ? ` · ${score}` : ''}${summary ? ` — ${summary}` : ''}`,
          tone: verdict === 'pass' ? 'info' : verdict === 'needs_fix' ? 'warning' : 'error',
        });
        await refreshProcedureLibrary();
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : 'Failed to run AI review';
        applyTraceNotice({ message, tone: 'error' });
      } finally {
        setAiReviewLoadingCaseId(null);
      }
    },
    [applyTraceNotice, refreshProcedureLibrary, token],
  );

  const handleSubmitLibraryProcedureForReview = useCallback(
    async (caseId: number) => {
      if (!token) {
        applyTraceNotice({ message: 'Sign in required to submit for review.', tone: 'warning' });
        return;
      }
      if (!caseId || !Number.isFinite(caseId)) return;
      setSubmitReviewLoadingCaseId(caseId);
      try {
        const res = await fetch(`/api/cases/${caseId}/submit-review`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ requestedVisibility: 'public' }),
        });
        const data: unknown = await res.json();
        if (!res.ok) {
          const message =
            data && typeof data === 'object' && 'message' in data && typeof (data as { message: unknown }).message === 'string'
              ? (data as { message: string }).message
              : 'Failed to submit for review';
          throw new Error(message);
        }
        applyTraceNotice({ message: 'Submitted for review.', tone: 'info' });
        await refreshProcedureLibrary();
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : 'Failed to submit for review';
        applyTraceNotice({ message, tone: 'error' });
      } finally {
        setSubmitReviewLoadingCaseId(null);
      }
    },
    [applyTraceNotice, refreshProcedureLibrary, token],
  );

  useEffect(() => {
    let cancelled = false;
    const loadSupportInfo = async () => {
      if (!token) return;
      try {
        const res = await fetch('/api/ai/support?countOnly=1', {
          headers: {
            Authorization: `Bearer ${token}`,
          },
        });
        if (!res.ok) return;
        const data: unknown = await res.json();
        if (cancelled || !data || typeof data !== 'object' || Array.isArray(data)) return;
        const count = (data as { count?: unknown }).count;
        if (typeof count === 'number' && Number.isFinite(count) && count > 0) {
          setSupportedMessageIdxLimit(Math.floor(count));
        }
      } catch {
        /* ignore */
      }
    };
    void loadSupportInfo();
    return () => {
      cancelled = true;
    };
  }, [token]);

  // Listen for external reload events (e.g., enrich completion)
  useEffect(() => {
      const handler: EventListener = () => {
          void handleReloadLibrary();
      };
      if (typeof window !== 'undefined') {
          window.addEventListener('refresh-message-library', handler);
      }
      return () => {
          if (typeof window !== 'undefined') {
              window.removeEventListener('refresh-message-library', handler);
          }
      };
  }, [handleReloadLibrary]);

  const getCanonicalNodesForMessageId = useCallback(
    (messageId: string) => {
      const id = String(messageId || '').trim();
      if (!id) return null;
      const template = library.find((msg) => msg.id === id || Boolean(msg.aliases?.includes(id)));
      if (!template) return null;
      const src =
        (baseFromRole(template.from_role) || baseRole(template.source, template.roleset) || template.source || '').trim();
      const dst =
        (baseFromRole(template.to_role) || baseRole(template.target, template.roleset) || template.target || '').trim();
      return src && dst ? { src, dst } : null;
    },
    [library],
  );

  useEffect(() => {
    if (useInstanceLanes) return;
    setSequence((prev) => prev.map((s) => normalizeStepNodes(s) as TestStep));
  }, [useInstanceLanes, setSequence]);

  useEffect(() => {
    if (!useInstanceLanes) return;
    const { sequence: nextSequence, roleMap, changed } = applyInstanceRoleMapToSequence(sequence, {
      roleMap: instanceRoleMap,
      getCanonicalNodesForMessageId,
    });
    if (!changed) return;
    const roleMapChanged = JSON.stringify(instanceRoleMap || null) !== JSON.stringify(roleMap);
    if (roleMapChanged) {
      setInstanceRoleMap(roleMap);
    }
    if (nextSequence !== sequence) {
      setSequence(nextSequence);
    }
  }, [getCanonicalNodesForMessageId, instanceRoleMap, sequence, setInstanceRoleMap, setSequence, useInstanceLanes]);

  const selectedStep = sequence.find(s => s.id === selectedStepId) || null;
  const highlightedNote = isFlowNote(selectedStep) ? selectedStep : flowNotesScope ? sequence.find(step => step.id === activeBuildNoteId) : undefined;
  const descriptionResolution = isFlowNote(highlightedNote) ? resolveDescription(highlightedNote, sequence, sequence) : undefined;
  const descriptionStepIds = descriptionResolution?.status === 'resolved' ? descriptionResolution.sourceTargetIds : [];
  const highlightedNoteId = highlightedNote?.id;
  const activeDescriptionId = highlightedNoteId;
  const [descriptionPreviewFeedback, setDescriptionPreviewFeedback] = useState<DescriptionPreviewFeedback>();
  const readingContext = `${conversationId}:${currentCaseId ?? 'draft'}`;
  const previousReadingMode = useRef({ mode: viewMode, context: readingContext });
  const readingEntryRevision = useRef(0);
  const [readingEntry, setReadingEntry] = useState<{ noteId?: string; stepId?: string; revision: number; context: string }>();
  useEffect(() => {
    const previous = previousReadingMode.current;
    previousReadingMode.current = { mode: viewMode, context: readingContext };
    if (previous.context !== readingContext) {
      setReadingEntry(undefined);
      setPreviewNotesOpen(false);
      return;
    }
    if (viewMode !== 'preview' || previous.mode !== 'build') return;
    setReadingEntry({ noteId: highlightedNoteId, stepId: highlightedNoteId ? undefined : selectedStepId ?? undefined,
      revision: ++readingEntryRevision.current, context: readingContext });
    setPreviewNotesOpen(Boolean(highlightedNoteId));
  }, [viewMode, highlightedNoteId, selectedStepId, readingContext]);
  const selectSourceStepFromPreview = useCallback((id: string) => {
    const source = sequence.find(step => step.id === id)
      ?? sequence.find(step => step.type === 'message' && step.previewRouting?.originalStepId === id);
    if (!source) return;
    setSelectedStepId(source.id);
    setSelectedProcedureInstanceId(null);
    setFlowNotesScope(null);
    setPropsVisible(true);
  }, [sequence]);
  const selectDescriptionFromPreview = useCallback((id: string) => {
    if (!sequence.some(step => step.id === id && isFlowNote(step))) return;
    setSelectedStepId(id);
    setSelectedProcedureInstanceId(null);
    setFlowNotesScope(null);
    setActiveBuildNoteId(id);
    setPropsVisible(true);
  }, [sequence]);
  const closeBuildNotes = useCallback(() => {
    const previous = flowNotesReturn.current;
    flowNotesReturn.current = null;
    setFlowNotesScope(null);
    setPropsDrawerOpen(false);
    setSelectedStepId(previous?.stepId ?? null);
    setSelectedProcedureInstanceId(previous?.procedureId ?? null);
  }, []);
  const openBuildNoteTarget = useCallback((id: string) => {
    flowNotesReturn.current = null;
    setFlowNotesScope(null);
    setSelectedProcedureInstanceId(null);
    setSelectedStepId(id);
  }, []);
  const workspaceSteps = useMemo(
      () => sequence.filter((step): step is MessageStep => step.type === 'message'),
      [sequence],
  );
  const buildMessageFromLibrary = useCallback(
      (messageId?: string, overrides?: GeneratedStep['ie_values']): MessageStep | null => {
           if (!messageId) return null;
           const template = library.find((msg) => msg.id === messageId || Boolean(msg.aliases?.includes(messageId)));
           if (!template) return null;
           const cloned: MessageStep = JSON.parse(JSON.stringify(template));
           const hasIEs = Boolean((cloned.mandatoryIEs?.length || 0) + (cloned.optionalIEs?.length || 0));
           cloned.ieLoadState = hasIEs ? 'ready' : 'loading';
           cloned.ieLoadError = undefined;
           cloned.mandatoryIEs = markDefaultValueSource(cloned.mandatoryIEs);
           cloned.optionalIEs = markDefaultValueSource(cloned.optionalIEs);
           const overrideLookup = buildIEOverrideLookup(overrides || null);
           if (overrideLookup) {
              cloned.mandatoryIEs = applyOverridesToNodes(cloned.mandatoryIEs, overrideLookup, [], 'ai');
              cloned.optionalIEs = applyOverridesToNodes(cloned.optionalIEs, overrideLookup, [], 'ai');
           }
           return cloned;
       },
       [library],
   );
  const aiPreviewStepLookup = useMemo(() => {
      const previewMap = new Map<string, Map<string, string>>();
      aiPreviewEntries.forEach((entry) => {
          const stepMap = new Map<string, string>();
          (entry.steps || []).forEach((step, index) => {
              const template = buildMessageFromLibrary(step.id, step.ie_values);
              const diagramStepId = step.id || `generated-${index}`;
              const derivedMessageId = step.id || template?.messageId || template?.id || diagramStepId;
              if (step.id) {
                  stepMap.set(step.id, diagramStepId);
              }
              if (derivedMessageId) {
                  stepMap.set(String(derivedMessageId), diagramStepId);
              }
          });
          previewMap.set(entry.id, stepMap);
      });
      return previewMap;
  }, [aiPreviewEntries, buildMessageFromLibrary]);
  const traceHighlightIds = useMemo(() => {
      const first = currentSelection?.items?.[0];
      if (!first || first.kind !== 'ie_trace') return undefined;
      const ids = new Set<string>();
      first.occurrences.forEach((occ) => {
          if (occ.stepUid) {
              ids.add(occ.stepUid);
          } else if (occ.messageId) {
              if (first.source === 'ai_preview' && first.previewId) {
                  const previewSteps = aiPreviewStepLookup.get(first.previewId);
                  const matched = previewSteps?.get(occ.messageId);
                  if (matched) {
                      ids.add(matched);
                  }
                  return;
              }
              const matched = workspaceSteps.find(
                  (step) => step.messageId === occ.messageId || step.id === occ.messageId,
              );
              if (matched) {
                  ids.add(matched.id);
              }
          }
      });
      return ids.size ? ids : undefined;
  }, [currentSelection, workspaceSteps, aiPreviewStepLookup]);
  const hasSelection = Boolean(currentSelection);
  const selectionPanelSource: 'workspace' | 'ai' =
      currentSelection?.items?.[0]?.source === 'ai_preview' ? 'ai' : 'workspace';
  const shouldShowSelectionDetail = hasSelection && !isSelectionDrawerHidden;
  const [isMobileViewport, setIsMobileViewport] = useState(() => {
    if (typeof window === 'undefined') return false;
    return window.matchMedia('(max-width: 1023px)').matches;
  });

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const media = window.matchMedia('(max-width: 1023px)');
    const handleChange = (event: MediaQueryListEvent) => setIsMobileViewport(event.matches);
    setIsMobileViewport(media.matches);
    if (typeof media.addEventListener === 'function') {
      media.addEventListener('change', handleChange);
      return () => media.removeEventListener('change', handleChange);
    }
    media.addListener(handleChange);
    return () => media.removeListener(handleChange);
  }, []);

  const closeSelectionDetail = useCallback(
    () => {
      setSelectionMode('focus');
      setSelectionDrawerHidden(true);
      setCurrentSelection(null);
      setPendingSelectionForChat(undefined);
      applyTraceNotice(null);
    },
    [applyTraceNotice],
  );
  const mobileSelectionDetailOpen = shouldShowSelectionDetail && isMobileViewport;
  const selectionDetailDialogRef = useFocusTrap<HTMLDivElement>(mobileSelectionDetailOpen, closeSelectionDetail);

  const isDesktopViewport = !isMobileViewport;
  const expandedDraftPreview = viewMode === 'build' && buildFocusMode === 'preview' && isDesktopViewport && draftPreviewExpanded;
  useEffect(() => {
    if (viewMode !== 'build' || buildFocusMode !== 'preview' || !isDesktopViewport) setDraftPreviewExpanded(false);
  }, [viewMode, buildFocusMode, isDesktopViewport]);
  useEffect(() => { setDraftPreviewExpanded(false); }, [conversationId, currentCaseId]);
  useEffect(() => {
    if (viewMode !== 'build' || buildFocusMode !== 'preview' || !isDesktopViewport) return;
    const element = buildWorkspaceRef.current;
    if (!element) return;
    const measure = () => { if (element.clientWidth > 0) setBuildWorkspaceWidth(element.clientWidth); };
    measure();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', measure);
      return () => window.removeEventListener('resize', measure);
    }
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [viewMode, buildFocusMode, isDesktopViewport]);
  useEffect(() => {
    if (!expandedDraftPreview) return;
    returnToEditingRef.current?.focus({ preventScroll: true });
  }, [expandedDraftPreview]);
  const returnToDraftEditing = useCallback(() => {
    setDraftPreviewExpanded(false);
    requestAnimationFrame(() => {
      const previous = draftEditorFocusRef.current;
      const target = previous?.isConnected && !previous.closest('[hidden]') ? previous : expandDraftTriggerRef.current;
      target?.focus({ preventScroll: true });
      draftEditorFocusRef.current = null;
    });
  }, []);
  const openDraftPreview = useCallback(() => {
    draftPreviewReturn.current = { drawerOpen: isPropsDrawerOpen, focus: document.activeElement instanceof HTMLElement ? document.activeElement : null };
    setLibraryDrawerOpen(false);
    setPropsDrawerOpen(false);
    setBuildFocusMode('preview');
  }, [isPropsDrawerOpen]);
  const returnFromDraftPreview = useCallback(() => {
    const previous = draftPreviewReturn.current;
    draftPreviewReturn.current = null;
    setBuildFocusMode('split');
    setPropsDrawerOpen(Boolean(previous?.drawerOpen || selectedStep || flowNotesScope));
    if (previous?.focus) requestAnimationFrame(() => previous.focus?.isConnected && previous.focus.focus({ preventScroll: true }));
  }, [selectedStep, flowNotesScope]);
  const openBuildNotes = useCallback((scope: { kind: 'case' } | { kind: 'procedure'; id: string }) => {
    flowNotesReturn.current = { stepId: selectedStepId, procedureId: selectedProcedureInstanceId };
    setSelectedStepId(null);
    setSelectedProcedureInstanceId(null);
    setFlowNotesScope(scope);
    setPropsVisible(true);
    if (isMobileViewport) setPropsDrawerOpen(true);
    if (buildFocusMode === 'flow') setBuildFocusMode('split');
  }, [selectedStepId, selectedProcedureInstanceId, buildFocusMode, isMobileViewport]);
  const closeBuildPropsDrawer = useCallback(() => {
    if (flowNotesScope) closeBuildNotes();
    setPropsDrawerOpen(false);
  }, [flowNotesScope, closeBuildNotes]);
  const mobileLibraryOpen = viewMode === 'build' && isMobileViewport && isLibraryDrawerOpen;
  const mobilePropsOpen = viewMode === 'build' && isMobileViewport && isPropsDrawerOpen;
  const libraryDrawerRef = useFocusTrap<HTMLDivElement>(mobileLibraryOpen, () => setLibraryDrawerOpen(false));
  const propsDrawerRef = useFocusTrap<HTMLDivElement>(mobilePropsOpen, closeBuildPropsDrawer);
  useBodyScrollLock(mobileSelectionDetailOpen || mobileLibraryOpen || mobilePropsOpen || snapshotNameDialogOpen);

  useEffect(() => {
    if (!isMobileViewport) {
      setLibraryDrawerOpen(false);
      setPropsDrawerOpen(false);
    }
  }, [isMobileViewport]);

  useEffect(() => {
    if (viewMode !== 'build') {
      setLibraryDrawerOpen(false);
      setPropsDrawerOpen(false);
    }
  }, [viewMode]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    window.localStorage.setItem(BUILD_SIDEBAR_WIDTH_KEY, String(sidebarWidth));
  }, [sidebarWidth]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    window.localStorage.setItem(BUILD_PROPS_WIDTH_KEY, String(propsWidth));
  }, [propsWidth]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    window.localStorage.setItem(BUILD_SIDEBAR_VISIBLE_KEY, String(sidebarVisible));
  }, [sidebarVisible]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    window.localStorage.setItem(BUILD_PROPS_VISIBLE_KEY, String(propsVisible));
  }, [propsVisible]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    window.localStorage.setItem(BUILD_FOCUS_MODE_KEY, buildFocusMode);
  }, [buildFocusMode]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    window.localStorage.setItem(ADMIN_SECTION_KEY, adminSection);
  }, [adminSection]);

  useEffect(() => {
    if (!resizingPanel) return;
    if (typeof window === 'undefined') return;
    const onMove = (event: PointerEvent) => {
      const activePointerId = resizePointerIdRef.current;
      if (activePointerId !== null && event.pointerId !== activePointerId) return;
      const start = resizeStartRef.current;
      if (!start) return;
      const dx = event.clientX - start.startX;
      if (resizingPanel === 'sidebar') {
        const nextWidth = clampNumber(start.startWidth + dx, 220, 420);
        setSidebarWidth(nextWidth);
        return;
      }
      if (resizingPanel === 'draft-editor') {
        setPropsWidth(clampNumber(start.startWidth + dx, 320, draftEditorMaxWidth));
        return;
      }
      const nextWidth = clampNumber(start.startWidth - dx, 320, 720);
      setPropsWidth(nextWidth);
    };
    const onUp = (event: PointerEvent) => {
      const activePointerId = resizePointerIdRef.current;
      if (activePointerId !== null && event.pointerId !== activePointerId) return;
      resizeStartRef.current = null;
      resizePointerIdRef.current = null;
      setResizingPanel(null);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
  }, [resizingPanel, draftEditorMaxWidth]);

  const startResize = (panel: 'sidebar' | 'props' | 'draft-editor') => (event: ReactPointerEvent) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const startWidth = panel === 'sidebar' ? sidebarWidth : panel === 'draft-editor' ? draftEditorWidth : propsWidth;
    resizeStartRef.current = { startX: event.clientX, startWidth };
    resizePointerIdRef.current = event.pointerId;
    setResizingPanel(panel);
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
    try {
      (event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId);
    } catch {
      // ignore
    }
  };

  const handleResizeKeyDown = (panel: 'sidebar' | 'props' | 'draft-editor') => (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight' && event.key !== 'Home' && event.key !== 'End') return;
    event.preventDefault();
    const step = event.altKey ? 4 : event.shiftKey ? 48 : 16;
    if (panel === 'draft-editor') {
      if (event.key === 'Home') return setPropsWidth(320);
      if (event.key === 'End') return setPropsWidth(draftEditorMaxWidth);
      const delta = event.key === 'ArrowRight' ? step : -step;
      setPropsWidth(clampNumber(draftEditorWidth + delta, 320, draftEditorMaxWidth));
      return;
    }
    if (panel === 'sidebar') {
      if (event.key === 'Home') return setSidebarWidth(220);
      if (event.key === 'End') return setSidebarWidth(420);
      const delta = event.key === 'ArrowRight' ? step : -step;
      setSidebarWidth((w) => clampNumber(w + delta, 220, 420));
      return;
    }
    if (event.key === 'Home') return setPropsWidth(320);
    if (event.key === 'End') return setPropsWidth(720);
    const delta = event.key === 'ArrowLeft' ? step : -step;
    setPropsWidth((w) => clampNumber(w + delta, 320, 720));
  };

  useEffect(() => {
    if (!isLayoutMenuOpen) return;
    const handler = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (layoutMenuRootRef.current && layoutMenuRootRef.current.contains(target)) return;
      setLayoutMenuOpen(false);
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [isLayoutMenuOpen]);

  useEffect(() => {
    if (!isLayoutMenuOpen) return;
    if (typeof window === 'undefined') return;
    const raf = window.requestAnimationFrame(() => {
      const firstItem = layoutMenuRef.current?.querySelector<HTMLButtonElement>(
        'button[role="menuitem"]:not([disabled]), button[role="menuitemradio"]:not([disabled]), button[role="menuitemcheckbox"]:not([disabled])',
      );
      firstItem?.focus?.();
    });
    return () => window.cancelAnimationFrame(raf);
  }, [isLayoutMenuOpen]);

  const focusLayoutMenuItem = (direction: 1 | -1) => {
    const items = Array.from(
      layoutMenuRef.current?.querySelectorAll<HTMLButtonElement>(
        'button[role="menuitem"]:not([disabled]), button[role="menuitemradio"]:not([disabled]), button[role="menuitemcheckbox"]:not([disabled])',
      ) ?? [],
    );
    if (!items.length) return;
    const active = document.activeElement as HTMLElement | null;
    const currentIndex = items.findIndex((item) => item === active);
    const nextIndex = currentIndex === -1 ? 0 : (currentIndex + direction + items.length) % items.length;
    items[nextIndex]?.focus?.();
  };

  const resetBuildLayout = () => {
    setBuildFocusMode('split');
    setSidebarVisible(true);
    setPropsVisible(true);
    setSidebarWidth(288);
    setPropsWidth(450);
  };
  const highlightContext = useMemo(() => {
      const first = currentSelection?.items?.[0];
      if (!first || first.kind !== 'ie_trace') {
          return {
              source: null as null | 'workspace' | 'ai_preview',
              previewId: undefined as string | undefined,
          };
      }
      const previewIdHint =
          first.previewId || (first.source === 'ai_preview' ? currentPreviewEntry?.id : undefined);
      return { source: first.source, previewId: previewIdHint };
  }, [currentSelection, currentPreviewEntry?.id]);
  const handleFocusChange = (nextId: string | null) => {
      setSelectionMode('focus');
      setSelectionDrawerHidden(false);
      if (!nextId) {
          setFocusedMessageId(null);
          return;
      }

      const workspaceMatch = workspaceSteps.find((step) => step.id === nextId || step.messageId === nextId) ?? null;
      const inWorkspace = Boolean(workspaceMatch);
      const workspaceFocusId = workspaceMatch?.id ?? nextId;

      const currentPreviewSteps = currentPreviewEntry?.steps || [];
      const inCurrentPreview = currentPreviewSteps.some((step) => step.id === nextId);
      const previewEntryId =
          inCurrentPreview
              ? currentPreviewEntry?.id ?? null
              : [...aiPreviewEntries]
                    .reverse()
                    .find(
                        (entry) =>
                            (entry.steps || []).some((step) => step.id === nextId) ||
                            (entry.displaySteps || []).some((step) => step.id === nextId),
                    )?.id ?? null;

      let resolvedFocusId = nextId;

      if (aiPreviewMode === 'workspace') {
          if (!inWorkspace && previewEntryId) {
              setAIPreviewMode('ai');
              if (previewEntryId !== activePreviewId) {
                  setActivePreviewId(previewEntryId);
              }
          } else if (inWorkspace) {
              resolvedFocusId = workspaceFocusId;
          }
      } else {
          if (!inCurrentPreview) {
              if (inWorkspace) {
                  setAIPreviewMode('workspace');
                  resolvedFocusId = workspaceFocusId;
              } else if (previewEntryId && previewEntryId !== activePreviewId) {
                  setActivePreviewId(previewEntryId);
              }
          }
      }

      setFocusedMessageId(resolvedFocusId);
  };

  const handleSelectionOverride = (
      selectionOverride: PreviewSelection | null,
      options?: { mode?: 'follow-focus' | 'clear' | 'manual' | 'focus' },
  ) => {
      if (selectionOverride) {
          const mode = options?.mode ?? 'manual';
          if (mode === 'focus') {
          setSelectionMode('focus');
          setSelectionDrawerHidden(false);
          const selectionWithHint =
              selectionOverride.modeHint === 'focus'
                  ? selectionOverride
                  : { ...selectionOverride, modeHint: 'focus' as const };
          setCurrentSelection(selectionWithHint);
          setFocusDrivenSelection(selectionWithHint);
          applyTraceNotice(null);
          return;
      }
      setSelectionMode('manual');
      setSelectionDrawerHidden(false);
          setCurrentSelection(selectionOverride);
          applyTraceNotice(null);
          recordRecentSelection(selectionOverride, { mode: 'manual' });
          return;
      }
      if (options?.mode === 'follow-focus') {
          setSelectionMode('focus');
          setSelectionDrawerHidden(false);
          setCurrentSelection(focusDrivenSelection);
          setPendingSelectionForChat(undefined);
          applyTraceNotice(null);
          return;
      }
      if (options?.mode === 'clear') {
          setSelectionMode('focus');
          setSelectionDrawerHidden(true);
          setCurrentSelection(null);
          setPendingSelectionForChat(undefined);
          applyTraceNotice(null);
          return;
      }
      setSelectionMode('focus');
      setSelectionDrawerHidden(true);
      setCurrentSelection(focusDrivenSelection ?? null);
      applyTraceNotice(null);
  };

  const handleRestoreRecentSelection = (selection: PreviewSelection) => {
      const first = selection.items?.[0];
          const shouldFollow =
              selection.modeHint === 'focus' || (selection.modeHint !== 'manual' && first?.kind !== 'ie_trace');
          if (shouldFollow) {
              setSelectionMode('focus');
              setSelectionDrawerHidden(false);
          const selectionWithHint =
              selection.modeHint === 'focus' ? selection : { ...selection, modeHint: 'focus' as const };
          setCurrentSelection(selectionWithHint);
          setFocusDrivenSelection(selectionWithHint);
              applyTraceNotice(null);
              if (first?.kind === 'message_step') {
                  setFocusedMessageId(first.stepUid || first.messageId || null);
              }
          } else {
          setSelectionMode('manual');
          setSelectionDrawerHidden(false);
          setCurrentSelection(selection);
          applyTraceNotice(null);
          const occ = first?.kind === 'ie_trace' ? first.occurrences?.[0] : null;
          if (occ) {
              setFocusedMessageId(occ.stepUid || occ.messageId);
          }
      }
      recordRecentSelection(selection, { mode: shouldFollow ? 'focus' : 'manual' });
  };

  const handlePromptSuggestionConsumed = (promptId: string) => {
      if (chatPromptSuggestion?.id === promptId) {
          setChatPromptSuggestion(null);
      }
  };

const handlePromptFromDetail = (question: string, selectionOverride?: PreviewSelection) => {
      const trimmed = question?.trim();
      if (!trimmed) return;
      const targetSelection = selectionOverride || currentSelection || focusDrivenSelection;
      if (selectionOverride) {
          handleSelectionOverride(selectionOverride);
      }
      if (targetSelection) {
          setPendingSelectionForChat(targetSelection);
      }
      setChatPromptSuggestion({
          id: `prompt-${Date.now()}`,
          text: trimmed,
      });
  };

  const buildTraceSelectionFromPath = useCallback(
      ({ path, pathKey, pathIds, label, source = 'workspace', previewId, messageStep }: TraceSelectionPayload): PreviewSelection | null => {
          if (!path?.length) return null;
          const current = currentSelection?.items?.[0];
          const normalizedTargetPath = normalizeIETracePath(path);
          const isSameTrace =
              current &&
              current.kind === 'ie_trace' &&
              current.ieName.trim().toLowerCase() === label.trim().toLowerCase() &&
              current.source === source &&
              ((source === 'ai_preview'
                  ? current.previewId === (previewId || currentPreviewEntry?.id)
                  : true)) &&
              current.occurrences?.some((occ) => {
                  const occurrencePath = normalizeIETracePath(occ.iePath || []);
                  return occurrencePath && normalizedTargetPath && occurrencePath === normalizedTargetPath;
              });
          if (isSameTrace) {
              applyTraceNotice({
                  message: 'Already tracing this IE. Use Follow chat focus to switch back.',
                  tone: 'info',
                  sticky: false,
              });
              return currentSelection;
          }
          if (source === 'ai_preview' && !library.length) {
              applyTraceNotice({
                  message:
                      'The AI preview IE templates are still loading. Please try again in a moment or switch back to the workspace.',
                  tone: 'info',
                  sticky: true,
              });
              return null;
          }
          const resolvePreviewSteps = (): IETraceSourceStep[] => {
              if (source !== 'ai_preview') {
                  return workspaceSteps
                    .filter((step): step is MessageStep => step.type === 'message')
                    .map(step => {
                      const traceStep = step.id === messageStep?.id ? messageStep : step;
                      return {
                        id: step.id,
                        messageId: step.messageId || step.id,
                        messageName: step.messageName,
                        summary: step.summary,
                        comment: step.comment,
                        mandatoryIEs: traceStep.mandatoryIEs || [],
                        optionalIEs: traceStep.optionalIEs || [],
                        captureFields: traceStep.capture?.fields,
                      };
                    });
              }
              const previewEntry =
                  (previewId ? aiPreviewEntries.find((entry) => entry.id === previewId) : currentPreviewEntry) || null;
              if (!previewEntry) {
                  return [];
              }
              return previewEntry.steps.flatMap((step, index): IETraceSourceStep[] => {
                      const template = buildMessageFromLibrary(step.id, step.ie_values);
                      if (!template) {
                          return [];
                      }
                      const diagramStepId = step.id || `generated-${index}`;
                      const derivedMessageId =
                          step.id || template.messageId || template.id || diagramStepId;
                      const derivedLabel =
                          step.label ||
                          template.messageName ||
                          template.summary ||
                          template.comment ||
                          'Message';
                      return [{
                          id: diagramStepId,
                          messageId: derivedMessageId,
                          messageName: derivedLabel,
                          summary: template.summary,
                          comment: template.comment,
                          mandatoryIEs: template.mandatoryIEs || [],
                          optionalIEs: template.optionalIEs || [],
                      }];
              });
          };
          const traceSteps = resolvePreviewSteps();
          if (!traceSteps.length) {
              applyTraceNotice({
                  message: 'No traceable steps were found. This usually means the current view is missing IE templates.',
                  tone: 'warning',
              });
              return null;
          }
          const occurrences = findIETraceOccurrences(traceSteps, { path, pathKey, pathIds });
          if (!occurrences.length) {
              console.warn('No IE trace occurrences found for path', path.join(' > '));
              applyTraceNotice({
                  message: 'No trace record for this IE was found in the current view.',
                  tone: 'warning',
              });
              return null;
          }
          const flowLabel = source === 'ai_preview' ? 'AI preview' : 'workspace';
          const focusHint = `Compare the observed values and IE paths for "${label}" across the ${flowLabel} steps. Describe differences and avoid assuming that a matching field proves value transfer.`;
          const traceSelection: PreviewSelection = {
              id: `trace-${Date.now()}`,
              modeHint: 'manual',
              source,
              previewId: source === 'ai_preview' ? previewId ?? currentPreviewEntry?.id : undefined,
              title: `Trace - ${label}`,
              items: [
                  {
                      kind: 'ie_trace',
                      source,
                      previewId: source === 'ai_preview' ? previewId ?? currentPreviewEntry?.id : undefined,
                      ieName: label,
                      occurrences,
                      focusHint,
                  },
              ],
          };
          setSelectionMode('manual');
          setSelectionDrawerHidden(false);
          setCurrentSelection(traceSelection);
          applyTraceNotice(null);
          recordRecentSelection(traceSelection);
          const first = occurrences[0];
          if (first) {
              setFocusedMessageId(first.stepUid || first.messageId);
          }
          return traceSelection;
      },
      [
          workspaceSteps,
          aiPreviewEntries,
          currentPreviewEntry,
          buildMessageFromLibrary,
          library.length,
          applyTraceNotice,
          currentSelection,
          recordRecentSelection,
      ],
  );

  const handleTraceSelectionRequest = useCallback(
      (payload: TraceSelectionPayload) => buildTraceSelectionFromPath(payload),
      [buildTraceSelectionFromPath],
  );

  const handleExplanationsUpdate = (items: AIExplanation[]) => {
      setLatestExplanations(items);
  };

  const resolveGeneratedStepsForShelf = useCallback(
    async (generatedSteps: GeneratedStep[], entry?: AIPreviewEntry | null): Promise<MessageStep[]> => {
      const resolved: MessageStep[] = [];
      for (let index = 0; index < generatedSteps.length; index += 1) {
        const step = generatedSteps[index];
        const rawMessageId = (step.messageId || step.message_id || step.id || '').trim();
        const rawMessageKey = step.messageKey ?? step.message_key;

        let resolvedMessageId = rawMessageId;
        const canBuildWithId = resolvedMessageId ? Boolean(buildMessageFromLibrary(resolvedMessageId)) : false;
        if ((!resolvedMessageId || !canBuildWithId) && rawMessageKey) {
          try {
            const res = await fetch('/api/messages/resolve', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                message_key: rawMessageKey,
                srcNode: step.srcNode,
                dstNode: step.dstNode,
                src: step.src,
                dst: step.dst,
              }),
            });
            const data: unknown = await res.json().catch(() => ({}));
            const payload =
              data && typeof data === 'object' && !Array.isArray(data) ? (data as Record<string, unknown>) : {};
            if (res.ok && typeof payload.messageId === 'string' && payload.messageId.trim()) {
              resolvedMessageId = payload.messageId.trim();
            }
          } catch {
            // ignore and fallback to stub
          }
        }

        const template = buildMessageFromLibrary(resolvedMessageId, step.ie_values);
        if (template) {
          const newStep: MessageStep = {
            ...template,
            id: `shelf-step-${entry?.id ?? 'preview'}-${Date.now()}-${index}`,
            type: 'message',
            stepNumber: index + 1,
            messageId: resolvedMessageId || template.messageId || template.id,
            source: step.src || step.srcNode || step.src_node || template.source,
            target: step.dst || step.dstNode || step.dst_node || template.target,
            protocol: step.protocol || template.protocol,
            messageName: step.label || template.messageName,
            summary: step.summary ?? template.summary,
            isEnabled: true,
          };
          resolved.push(newStep);
          continue;
        }

        const srcNode = step.srcNode ?? step.src_node;
        const dstNode = step.dstNode ?? step.dst_node;
        const src = step.src || srcNode || (rawMessageKey as MessageKey | undefined)?.from || 'Unknown';
        const dst = step.dst || dstNode || (rawMessageKey as MessageKey | undefined)?.to || 'Unknown';
        const inferredProtocol =
          step.protocol ||
          (rawMessageKey as MessageKey | undefined)?.protocol ||
          (resolvedMessageId && resolvedMessageId.includes('.') ? resolvedMessageId.split('.')[1] : '') ||
          'Unknown';
        const messageName = step.label || (rawMessageKey as MessageKey | undefined)?.message || resolvedMessageId || `Step ${index + 1}`;

        resolved.push({
          id: `shelf-step-${entry?.id ?? 'preview'}-${Date.now()}-${index}`,
          type: 'message',
          stepNumber: index + 1,
          protocol: inferredProtocol,
          messageName,
          direction: 'uplink',
          source: src,
          target: dst,
          messageId: resolvedMessageId || undefined,
          mandatoryIEs: [],
          optionalIEs: [],
          isEnabled: true,
          summary: step.summary,
          comment: 'Unresolved AI step (message not found in library).',
          librarySource: 'ai_stub',
          docStatus: 'stub',
        });
      }
      return resolved;
    },
    [buildMessageFromLibrary],
  );

  const handleSavePreviewToShelf = useCallback(
    async (entry: AIPreviewEntry) => {
      const steps = entry.displaySteps?.length ? entry.displaySteps : entry.steps || [];
      if (!steps.length) {
        applyTraceNotice({ message: 'No steps to save to shelf.', tone: 'warning' });
        return;
      }
      try {
        const resolvedSteps = await resolveGeneratedStepsForShelf(steps, entry);
        if (!resolvedSteps.length) {
          applyTraceNotice({ message: 'Failed to resolve steps for shelf.', tone: 'error' });
          return;
        }
        const title = (entry.title || `AI draft ${new Date(entry.createdAt || Date.now()).toLocaleString()}`).trim() || 'AI draft';
        const item: ProcedureShelfItem = {
          id: `ai-${entry.id}`,
          title,
          steps: resolvedSteps,
          source: 'ai',
          createdAt: new Date().toISOString(),
          previewId: entry.id,
          version: 1,
        };
        addShelfItem(item);
        applyTraceNotice({ message: `Saved to shelf: "${title}" (${resolvedSteps.length} steps).`, tone: 'info' });
      } catch (error: unknown) {
        const message =
          error instanceof Error ? error.message : typeof error === 'string' ? error : 'Failed to save to shelf.';
        applyTraceNotice({ message, tone: 'error', sticky: false });
      }
    },
    [addShelfItem, applyTraceNotice, resolveGeneratedStepsForShelf],
  );

  const getInsertIndexAfterSelection = useCallback(() => {
    if (selectedStepId) {
      const idx = sequence.findIndex((step) => step.id === selectedStepId);
      if (idx >= 0) return idx + 1;
    }
    if (selectedProcedureInstanceId) {
      for (let idx = sequence.length - 1; idx >= 0; idx -= 1) {
        if (sequence[idx]?.procedureInstanceId === selectedProcedureInstanceId) {
          return idx + 1;
        }
      }
    }
    return sequence.length;
  }, [selectedProcedureInstanceId, selectedStepId, sequence]);

  const captureEditContext = useRef({ token, ownerId: user?.id, conversationId, currentCaseId, savedCaseRevision, currentCaseVisibility, sequence });
  captureEditContext.current = { token, ownerId: user?.id, conversationId, currentCaseId, savedCaseRevision, currentCaseVisibility, sequence };
  const [descriptionSession, setDescriptionSession] = useState<(CaptureDescriptionSession & { resolveScope: boolean }) | null>(null);
  const [describeImported, setDescribeImported] = useState<{ steps: MessageStep[]; token: string; ownerId: number } | null>(null);
  const descriptionTrigger = useRef<HTMLButtonElement | null>(null);
  const retainedCapture = useMemo((): RetainedCaptureSelection | undefined => {
    if (!onImportCapture || !token || currentCaseVisibility !== 'private') return;
    const imported = sequence.filter((step): step is MessageStep => step.type === 'message'
      && Boolean(step.capture?.assetId && step.capture.pcapSha256));
    const assets = new Set(imported.map(step => step.capture?.assetId));
    const current = imported.find(step => step.id === selectedStepId)
      ?? (assets.size === 1 ? imported[0] : undefined);
    const capture = current?.capture;
    if (!capture?.assetId || !capture.pcapSha256) return;
    const index = captureInsertionIndex(sequence, getInsertIndexAfterSelection());
    const flow = flowSteps(sequence);
    const anchor = index < sequence.length ? flowSteps(sequence.slice(0, index)).at(-1) : undefined;
    return {
      assetId: capture.assetId,
      pcapSha256: capture.pcapSha256,
      decodeRevision: capture.decodeRevision,
      caseRevision: savedCaseRevision,
      focusMessageId: capture.messageIds[0],
      includedMessageIds: imported.filter(step => step.capture?.assetId === capture.assetId)
        .flatMap(step => step.capture?.messageIds ?? []),
      insertAfter: anchor ? { id: anchor.id, stepNumber: flow.indexOf(anchor) + 1 } : null,
    };
  }, [currentCaseVisibility, getInsertIndexAfterSelection, onImportCapture, savedCaseRevision, selectedStepId, sequence, token]);

  const descriptionSessionCurrent = descriptionSession && viewMode === 'build' && currentCaseVisibility === 'private'
    && user?.id === descriptionSession.ownerId && token === descriptionSession.token
    && conversationId === descriptionSession.conversationId && currentCaseId === descriptionSession.caseId
    && savedCaseRevision === descriptionSession.caseRevision && sequence === descriptionSession.sequence
    && retainedCapture?.assetId === descriptionSession.source.assetId
    && retainedCapture?.decodeRevision === descriptionSession.source.decodeRevision
    && retainedCapture?.pcapSha256 === descriptionSession.source.pcapSha256;

  useEffect(() => {
    if (descriptionSession && !descriptionSessionCurrent) setDescriptionSession(null);
  }, [descriptionSession, descriptionSessionCurrent]);

  const openCaptureDescriptions = useCallback((resolveScope: boolean) => {
    if (!token || user?.id == null || !retainedCapture?.decodeRevision) return;
    const { assetId, pcapSha256, decodeRevision } = retainedCapture;
    setDescriptionSession({ source: { assetId, pcapSha256, decodeRevision,
      ...(currentCaseId != null ? { caseId: currentCaseId, caseRevision: savedCaseRevision } : {}) }, sequence,
      token, ownerId: user.id, conversationId, caseId: currentCaseId, caseRevision: savedCaseRevision, resolveScope,
      messageIds: [...new Set(retainedCapture.includedMessageIds)] });
  }, [token, user?.id, retainedCapture, sequence, conversationId, currentCaseId, savedCaseRevision]);

  useEffect(() => {
    if (!describeImported) return;
    if (sequence === describeImported.steps && token === describeImported.token && user?.id === describeImported.ownerId
      && currentCaseId == null && viewMode === 'build') openCaptureDescriptions(false);
    setDescribeImported(null);
  }, [describeImported, sequence, token, user?.id, currentCaseId, viewMode, openCaptureDescriptions]);

  const applyReviewedDescriptions = (session: CaptureDescriptionSession, next: TestStep[]) => {
    const current = captureEditContext.current;
    if (current.token !== session.token || current.ownerId !== session.ownerId
      || current.conversationId !== session.conversationId || current.currentCaseId !== session.caseId
      || current.savedCaseRevision !== session.caseRevision || current.sequence !== session.sequence
      || current.currentCaseVisibility !== 'private') return false;
    editSequence(next);
    return true;
  };

  const addCaptureMessages = (draft: CaptureImportDraft, source: RetainedCaptureSelection) => {
    const current = captureEditContext.current;
    if (!token || current.token !== token || current.conversationId !== conversationId
      || current.currentCaseId !== currentCaseId || current.currentCaseVisibility !== 'private'
      || draft.assetId !== source.assetId || !draft.steps.length) return false;
    const existing = current.sequence.filter((step): step is MessageStep =>
      step.type === 'message' && step.capture?.assetId === source.assetId);
    if (!existing.length || existing.some(step => step.capture?.pcapSha256 !== source.pcapSha256)) return false;
    const messageIds = new Set(existing.flatMap(step => step.capture?.messageIds ?? []));
    if (draft.steps.some(step => step.capture?.assetId !== source.assetId
      || step.capture.pcapSha256 !== source.pcapSha256 || step.capture.messageIds.some(id => messageIds.has(id)))) return false;
    const anchor = source.insertAfter && current.sequence.find(step => step.id === source.insertAfter?.id);
    if (source.insertAfter && (!anchor || flowSteps(current.sequence).indexOf(anchor) + 1 !== source.insertAfter.stepNumber)) return false;
    const index = anchor ? current.sequence.indexOf(anchor) + 1 : current.sequence.length;
    if (captureInsertionIndex(current.sequence, index) !== index) return false;
    const next = [...current.sequence.slice(0, index), ...draft.steps, ...current.sequence.slice(index)];
    editSequence(next.map((step, position) => step.stepNumber === position + 1 ? step : { ...step, stepNumber: position + 1 }));
    setSelectedStepId(draft.steps[0].id);
    setSelectedProcedureInstanceId(null);
    return true;
  };

  const handleAddFlowItem = (kind: StepOperation['kind'] | 'description', procedureScope?: string | null, descriptionContext?: { stepId: string; placement: 'steps' | 'between' }) => {
      const procedureEnd = typeof procedureScope === 'string'
        ? sequence.reduce((end, step, index) => step.procedureInstanceId === procedureScope ? index + 1 : end, -1)
        : -1;
      const insertIndex = kind === 'description' && procedureScope === null ? sequence.length
        : kind === 'description' && procedureEnd >= 0 ? procedureEnd : getInsertIndexAfterSelection();
      const selected = sequence.find(step => step.id === (descriptionContext?.stepId ?? selectedStepId));
      const scopedStep = procedureScope ? sequence.find(step => step.procedureInstanceId === procedureScope) : undefined;
      const ownerStep = procedureScope === undefined ? selected : scopedStep;
      const items = flowSteps(sequence);
      const followingStep = descriptionContext ? items[items.findIndex(step => step.id === descriptionContext.stepId) + 1] : undefined;
      if (descriptionContext && (!selected || (descriptionContext.placement === 'between' && !followingStep))) return;
      const newStep: GenericStep = {
          id: `${kind === 'description' ? 'description' : 'operation'}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          type: 'generic',
          stepNumber: insertIndex + 1,
          title: kind === 'description' ? 'New description' : kind === 'action' ? 'New action' : kind === 'configuration' ? 'Configuration change' : 'Wait condition',
          children: [],
          ...(kind === 'description' ? { annotation: {
              text: '',
              documentOrder: Math.max(0, ...flowNotes(sequence).map(note => note.annotation.documentOrder ?? note.stepNumber)) + 1,
              ...(descriptionContext?.placement === 'steps' ? { placement: { kind: 'steps' as const }, targetStepIds: [descriptionContext.stepId] }
                : descriptionContext?.placement === 'between' ? { placement: { kind: 'between' as const, afterStepId: descriptionContext.stepId, beforeStepId: followingStep!.id } } : {}),
          } } : { operation: {
              kind, phase: 'timeline', provenance: 'scenario',
              ...(kind === 'wait' ? { wait: { mode: 'duration' as const } } : {}),
              ...(kind === 'configuration' ? { configuration: [{ path: '', value: '' }] } : {}),
          } }),
          ...(ownerStep?.procedureInstanceId ? {
              procedureInstanceId: ownerStep.procedureInstanceId,
              procedureTitle: ownerStep.procedureTitle,
              procedureSource: ownerStep.procedureSource,
          } : {}),
      };
      const next = [...sequence];
      next.splice(insertIndex, 0, newStep);
      editSequence(next.map((step, index) => ({ ...step, stepNumber: index + 1 })));
      if (kind === 'description') setFlowNotesScope(null);
      setSelectedStepId(newStep.id);
      setSelectedProcedureInstanceId(null);
      setPropsVisible(true);
      if (buildFocusMode === 'flow') setBuildFocusMode('split');
  };

  const handleAddStep = (messageData: MessageStep) => {
      const baseMessageId = messageData.id;
      const templateHasIEs = Boolean((messageData.mandatoryIEs?.length || 0) + (messageData.optionalIEs?.length || 0));
      const selectedStep = selectedStepId ? sequence.find((step) => step.id === selectedStepId) : undefined;
      const inheritedProcedure =
        selectedStep && selectedStep.procedureInstanceId
          ? {
              procedureInstanceId: selectedStep.procedureInstanceId,
              procedureTitle: selectedStep.procedureTitle,
              procedureSource: selectedStep.procedureSource,
            }
          : null;
      const insertIndex = getInsertIndexAfterSelection();
      const newStep: MessageStep = {
          ...messageData,
          id: `step-${Date.now()}-${Math.random().toString(36).substr(2, 5)}`,
          messageId: baseMessageId,
          stepNumber: 0, // Will be recalculated
          ...(inheritedProcedure ?? {}),
          // Ensure deep copy of IEs so they can be edited independently
          mandatoryIEs: markDefaultValueSource(JSON.parse(JSON.stringify(messageData.mandatoryIEs))),
          optionalIEs: markDefaultValueSource(JSON.parse(JSON.stringify(messageData.optionalIEs))),
          ieLoadState: templateHasIEs ? 'ready' : 'loading',
          ieLoadError: undefined,
      };
      const newSequence = [...sequence];
      newSequence.splice(insertIndex, 0, newStep);
      const updatedSequence = newSequence.map((step, idx) => ({
          ...step,
          stepNumber: idx + 1
      }));
      editSequence(updatedSequence);
      setSelectedStepId(newStep.id);
      setSelectedProcedureInstanceId(null);
      if (!templateHasIEs) {
        void ensureMessageDetailLoaded(baseMessageId);
      }
  };

  const handleDropNew = (messageData: MessageStep, index: number) => {
      const baseMessageId = messageData.id;
      const templateHasIEs = Boolean((messageData.mandatoryIEs?.length || 0) + (messageData.optionalIEs?.length || 0));
      const rightNeighbor = sequence[index];
      const inheritedProcedure =
        index < sequence.length && rightNeighbor?.procedureInstanceId
          ? {
              procedureInstanceId: rightNeighbor.procedureInstanceId,
              procedureTitle: rightNeighbor.procedureTitle,
              procedureSource: rightNeighbor.procedureSource,
            }
          : null;
      const newStep: MessageStep = {
          ...messageData,
          id: `step-${Date.now()}-${Math.random().toString(36).substr(2, 5)}`,
          messageId: baseMessageId,
          stepNumber: 0, // Will be recalculated
          ...(inheritedProcedure ?? {}),
          mandatoryIEs: markDefaultValueSource(JSON.parse(JSON.stringify(messageData.mandatoryIEs))),
          optionalIEs: markDefaultValueSource(JSON.parse(JSON.stringify(messageData.optionalIEs))),
          ieLoadState: templateHasIEs ? 'ready' : 'loading',
          ieLoadError: undefined,
      };
      
      const newSequence = [...sequence];
      newSequence.splice(index, 0, newStep);
      
      // Recalculate step numbers
      const updatedSequence = newSequence.map((step, idx) => ({
          ...step,
          stepNumber: idx + 1
      }));
      
      editSequence(updatedSequence);
      setSelectedStepId(newStep.id);
      setSelectedProcedureInstanceId(null);
      if (!templateHasIEs) {
        void ensureMessageDetailLoaded(baseMessageId);
      }
  };

  const handleReorder = (fromIndex: number, toIndex: number) => {
      const newSequence = [...sequence];
      const [movedOriginal] = newSequence.splice(fromIndex, 1);
      newSequence.splice(toIndex, 0, movedOriginal);

      const moved = newSequence[toIndex];
      const prev = toIndex > 0 ? newSequence[toIndex - 1] : undefined;
      const next = toIndex < newSequence.length - 1 ? newSequence[toIndex + 1] : undefined;
      const prevProcedure = prev?.procedureInstanceId;
      const nextProcedure = next?.procedureInstanceId;

      if (!moved?.procedureInstanceId && prevProcedure && prevProcedure === nextProcedure) {
        newSequence[toIndex] = {
          ...moved,
          procedureInstanceId: prevProcedure,
          procedureTitle: prev?.procedureTitle,
          procedureSource: prev?.procedureSource,
        };
      } else if (moved?.procedureInstanceId) {
        const stillAdjacent =
          prevProcedure === moved.procedureInstanceId || nextProcedure === moved.procedureInstanceId;
        if (!stillAdjacent) {
          newSequence[toIndex] = {
            ...moved,
            procedureInstanceId: undefined,
            procedureTitle: undefined,
            procedureSource: undefined,
          };
        }
      }
       
      // Recalculate step numbers
      const updatedSequence = newSequence.map((step, idx) => ({
          ...step,
          stepNumber: idx + 1
      }));
      
      editSequence(updatedSequence);
  };

  const handleMoveProcedureRun = useCallback(
    (payload: { procedureInstanceId: string; startIndex: number; length: number }, toIndex: number) => {
      editSequence((prev) => {
        const startIndex = Math.max(0, Math.floor(payload.startIndex));
        const length = Math.max(0, Math.floor(payload.length));
        if (!payload.procedureInstanceId || length <= 0) return prev;
        if (startIndex >= prev.length) return prev;

        let runStart = startIndex;
        let runLength = length;
        const expectedId = payload.procedureInstanceId;
        const sliceCandidate = prev.slice(runStart, runStart + runLength);
        const isSliceValid =
          sliceCandidate.length === runLength && sliceCandidate.every((step) => step.procedureInstanceId === expectedId);
        if (!isSliceValid) {
          if (prev[runStart]?.procedureInstanceId === expectedId) {
            let first = runStart;
            while (first > 0 && prev[first - 1]?.procedureInstanceId === expectedId) first -= 1;
            let end = runStart + 1;
            while (end < prev.length && prev[end]?.procedureInstanceId === expectedId) end += 1;
            runStart = first;
            runLength = end - first;
          } else {
            const first = prev.findIndex(
              (step, idx) => step.procedureInstanceId === expectedId && prev[idx - 1]?.procedureInstanceId !== expectedId,
            );
            if (first < 0) return prev;
            let end = first + 1;
            while (end < prev.length && prev[end]?.procedureInstanceId === expectedId) end += 1;
            runStart = first;
            runLength = end - first;
          }
        }

        if (runStart < 0 || runLength <= 0) return prev;
        const slice = prev.slice(runStart, runStart + runLength);
        if (!slice.length) return prev;

        const remaining = [...prev.slice(0, runStart), ...prev.slice(runStart + runLength)];
        let insertIndex = Math.max(0, Math.floor(toIndex));
        if (insertIndex > runStart) {
          insertIndex = Math.max(0, insertIndex - runLength);
        }
        insertIndex = Math.min(remaining.length, insertIndex);
        remaining.splice(insertIndex, 0, ...slice);

        return remaining.map((step, idx) => ({ ...step, stepNumber: idx + 1 }));
      });
      setSelectedStepId(null);
      setSelectedProcedureInstanceId(payload.procedureInstanceId);
    },
    [editSequence],
  );

  const handleDetachProcedure = useCallback(
    (stepId: string) => {
      editSequence((prev) =>
        prev.map((step) =>
          step.id === stepId
            ? { ...step, procedureInstanceId: undefined, procedureTitle: undefined, procedureSource: undefined }
            : step,
        ),
      );
      if (selectedStepId === stepId) {
        setSelectedProcedureInstanceId(null);
      }
    },
    [selectedStepId, editSequence],
  );

  const mapShelfSourceToStepSource = useCallback((source: ProcedureShelfItem['source']): TestStep['procedureSource'] => {
    if (source === 'ai') return 'ai';
    if (source === 'public') return 'public';
    if (source === 'custom' || source === 'workspace') return 'custom';
    if (source === 'shelf') return 'shelf';
    return 'unknown';
  }, []);

  const insertProcedureIntoSequence = useCallback(
    (procedure: Pick<ProcedureShelfItem, 'id' | 'title' | 'steps' | 'source'>, atIndex?: number) => {
      const insertIndex = atIndex ?? getInsertIndexAfterSelection();
      const now = Date.now();
      const procedureInstanceId = `proc-shelf-${procedure.id}-${now}-${Math.random().toString(36).slice(2, 6)}`;
      const procedureSource = mapShelfSourceToStepSource(procedure.source);
      const title = (procedure.title || 'Procedure').trim() || 'Procedure';

      const inserted = cloneFlowSteps(procedure.steps || [], {
        id: (_step, idx) => `step-${now}-${idx}-${Math.random().toString(36).slice(2, 6)}`,
        procedureInstanceId,
        procedureTitle: title,
        procedureSource,
        stepNumber: () => 0,
      }).map(cloned => {
        if (cloned.type === 'message') {
          cloned.isEnabled = cloned.isEnabled ?? true;
          cloned.mandatoryIEs = Array.isArray(cloned.mandatoryIEs) ? cloned.mandatoryIEs : [];
          cloned.optionalIEs = Array.isArray(cloned.optionalIEs) ? cloned.optionalIEs : [];
        } else {
          cloned.children = Array.isArray(cloned.children) ? cloned.children : [];
        }
        return cloned;
      });

      if (!inserted.length) return;

      const next = [...sequence];
      next.splice(Math.max(0, Math.min(insertIndex, next.length)), 0, ...inserted);
      const updated = next.map((step, idx) => ({ ...step, stepNumber: idx + 1 }));
      editSequence(updated);
      setSelectedProcedureInstanceId(procedureInstanceId);
      setSelectedStepId(inserted.find(step => step.type !== 'generic' || !step.annotation)?.id || null);
    },
    [getInsertIndexAfterSelection, mapShelfSourceToStepSource, sequence, editSequence, setSelectedProcedureInstanceId, setSelectedStepId],
  );

  const handleInsertShelfProcedure = useCallback(
    (procedure: ProcedureShelfItem) => {
      insertProcedureIntoSequence(procedure);
    },
    [insertProcedureIntoSequence],
  );

  const handleInsertLibraryProcedure = useCallback(
    (procedure: ProcedureLibraryItem) => {
      insertProcedureIntoSequence({
        id: `case-${procedure.caseId}`,
        title: procedure.title,
        steps: procedure.steps,
        source: procedure.source,
      });
    },
    [insertProcedureIntoSequence],
  );

  const handleInsertFromPublicProcedures = useCallback(
    (procedure: ProcedureLibraryItem) => {
      handleInsertLibraryProcedure(procedure);
      setPublicProceduresModalOpen(false);
    },
    [handleInsertLibraryProcedure],
  );

  const handleDropProcedure = useCallback(
    (payload: { id: string; title: string; steps: TestStep[]; source?: string }, index: number) => {
      const source = (payload.source as ProcedureShelfItem['source'] | undefined) ?? 'shelf';
      insertProcedureIntoSequence({ id: payload.id, title: payload.title, steps: payload.steps, source }, index);
    },
    [insertProcedureIntoSequence],
  );

  const handleSaveWorkspaceProcedureToShelf = useCallback(
    (procedureInstanceId: string) => {
      if (!procedureInstanceId) return;
      const procSteps = sequence.filter((step) => step.procedureInstanceId === procedureInstanceId);
      if (!procSteps.length) {
        applyTraceNotice({ message: 'No steps found for this procedure.', tone: 'warning' });
        return;
      }
      const first = procSteps[0];
      const title =
        (first?.procedureTitle || `Procedure ${new Date().toLocaleString()}`).trim() || `Procedure ${new Date().toLocaleString()}`;
      const now = Date.now();
      const sanitizedSteps = cloneFlowSteps(procSteps, {
        id: (_step, idx) => `shelf-ws-${now}-${idx}-${Math.random().toString(36).slice(2, 6)}`,
        stepNumber: (_step, idx) => idx + 1,
      }).map(cloned => {
        cloned.procedureInstanceId = undefined;
        cloned.procedureTitle = undefined;
        cloned.procedureSource = undefined;
        if (cloned.type === 'message') {
          cloned.isEnabled = true;
          cloned.mandatoryIEs = Array.isArray(cloned.mandatoryIEs) ? cloned.mandatoryIEs : [];
          cloned.optionalIEs = Array.isArray(cloned.optionalIEs) ? cloned.optionalIEs : [];
        } else {
          cloned.children = Array.isArray(cloned.children) ? cloned.children : [];
        }
        return cloned;
      });

      const item: ProcedureShelfItem = {
        id: `ws-${procedureInstanceId}-${now}-${Math.random().toString(36).slice(2, 6)}`,
        title,
        steps: sanitizedSteps,
        source: 'workspace',
        createdAt: new Date().toISOString(),
        version: 1,
      };
      addShelfItem(item);
      applyTraceNotice({ message: `Saved to shelf: "${title}" (${sanitizedSteps.length} steps).`, tone: 'info' });
    },
    [addShelfItem, applyTraceNotice, sequence],
  );

  const handleSaveCurrentCaseToShelf = useCallback(() => {
    const steps = sequence;
    if (!steps.length) {
      applyTraceNotice({ message: 'This case has no steps to save.', tone: 'warning' });
      return;
    }
    const baseTitle = (caseName || 'Untitled Case').trim() || 'Untitled Case';
    const now = Date.now();
    const sanitizedSteps = cloneFlowSteps(steps, {
      id: (_step, idx) => `shelf-case-${now}-${idx}-${Math.random().toString(36).slice(2, 6)}`,
      stepNumber: (_step, idx) => idx + 1,
    }).map(cloned => {
      cloned.procedureInstanceId = undefined;
      cloned.procedureTitle = undefined;
      cloned.procedureSource = undefined;
      if (cloned.type === 'message') {
        cloned.isEnabled = true;
        cloned.mandatoryIEs = Array.isArray(cloned.mandatoryIEs) ? cloned.mandatoryIEs : [];
        cloned.optionalIEs = Array.isArray(cloned.optionalIEs) ? cloned.optionalIEs : [];
      } else {
        cloned.children = Array.isArray(cloned.children) ? cloned.children : [];
      }
      return cloned;
    });
    const item: ProcedureShelfItem = {
      id: `case-${currentCaseId ?? 'local'}-${now}-${Math.random().toString(36).slice(2, 6)}`,
      title: baseTitle,
      steps: sanitizedSteps,
      source: 'workspace',
      createdAt: new Date().toISOString(),
      notes: (caseDescription || '').trim() || undefined,
      version: 1,
    };
    addShelfItem(item);
    applyTraceNotice({ message: `Saved case to shelf: "${baseTitle}" (${sanitizedSteps.length} steps).`, tone: 'info' });
  }, [addShelfItem, applyTraceNotice, caseDescription, caseName, currentCaseId, sequence]);

  const handleRenameProcedureInstance = useCallback(
    (procedureInstanceId: string, title: string) => {
      const nextTitle = (title || '').trim();
      if (!procedureInstanceId || !nextTitle) return;
      editSequence((prev) =>
        prev.map((step) =>
          step.procedureInstanceId === procedureInstanceId ? { ...step, procedureTitle: nextTitle } : step,
        ),
      );
    },
    [editSequence],
  );

  const handleUngroupProcedureInstance = useCallback(
    (procedureInstanceId: string) => {
      if (!procedureInstanceId) return;
      editSequence((prev) =>
        prev.map((step) =>
          step.procedureInstanceId === procedureInstanceId
            ? { ...step, procedureInstanceId: undefined, procedureTitle: undefined, procedureSource: undefined }
            : step,
        ),
      );
      if (selectedProcedureInstanceId === procedureInstanceId) {
        setSelectedProcedureInstanceId(null);
      }
    },
    [selectedProcedureInstanceId, editSequence],
  );

  const handleRenameShelfProcedure = useCallback(
    (id: string, title: string) => {
      const next = (title || '').trim();
      if (!id || !next) return;
      updateShelfItem(id, { title: next });
    },
    [updateShelfItem],
  );

  const handleDeleteStep = async (id: string) => {
      const step = sequence.find(s => s.id === id);
      const label = step?.type === 'message' ? step.messageName || 'this step'
        : isFlowNote(step) ? step.title.trim() || 'this description' : 'this step';
      const confirmed = await confirm({
        title: `Delete "${label}"?`,
        description: 'You can undo this change from the flow toolbar.',
        confirmText: 'Delete',
        cancelText: 'Cancel',
        tone: 'danger',
      });
      if (!confirmed) return;
      // Confirmation can remain open while message details finish loading.
      editSequence(current => current.filter(s => s.id !== id)
        .map((step, index) => ({ ...step, stepNumber: index + 1 })));
      if (selectedStepId === id) {
          setSelectedStepId(null);
      }
      if (selectedProcedureInstanceId && !sequence.some((step) => step.id !== id && step.procedureInstanceId === selectedProcedureInstanceId)) {
          setSelectedProcedureInstanceId(null);
      }
  };

  const handleDuplicateStep = (id: string) => {
    const idx = sequence.findIndex(s => s.id === id);
    if (idx === -1) return;
    const clone = { ...sequence[idx], id: crypto.randomUUID(), stepNumber: idx + 2 };
    if (clone.type === 'message') delete clone.readingGroup;
    const next = [...sequence];
    next.splice(idx + 1, 0, clone);
    editSequence(next.map((s, i) => ({ ...s, stepNumber: i + 1 })));
  };

  const handleUpdateStep = (id: string, updatedStep: TestStep) => {
      const previous = sequence.find(step => step.id === id);
      if (isFlowNote(previous) && isFlowNote(updatedStep) && previous.procedureInstanceId !== updatedStep.procedureInstanceId) {
        editSequence(current => {
          const next = current.filter(step => step.id !== id);
          const ownerEnd = updatedStep.procedureInstanceId ? next.reduce((end, step, i) => step.procedureInstanceId === updatedStep.procedureInstanceId ? i + 1 : end, -1) : next.length;
          next.splice(ownerEnd < 0 ? next.length : ownerEnd, 0, updatedStep);
          return next.map((step, i) => ({ ...step, stepNumber: i + 1 }));
        });
        return;
      }
      editStep(id, updatedStep);
  };

  const handleRefreshStepFromTruth = useCallback(
    async (stepId: string) => {
      if (!stepId) return;
      const target = sequence.find((step) => step.id === stepId);
      if (!target || target.type !== 'message') return;
      const msgStep = target as MessageStep;
      const messageId = msgStep.messageId || msgStep.id;
      if (!messageId) return;
      const detail = await ensureMessageDetailLoaded(messageId);
      const effectiveLibrary = detail ? [detail, ...library] : library;
      setSequence((prev) =>
        prev.map((step) => {
          if (step.id !== stepId) return step;
          if (step.type !== 'message') return step;
          return refreshMessageStepFromTruth(step as MessageStep, effectiveLibrary);
        }),
      );
    },
    [ensureMessageDetailLoaded, library, refreshMessageStepFromTruth, sequence, setSequence],
  );

  const canRefreshSelectedFromTruth = useMemo(() => {
    if (!selectedStep || selectedStep.type !== 'message') return false;
    const messageId = (selectedStep as MessageStep).messageId || selectedStep.id;
    if (!messageId) return false;
    return library.some((msg) => msg.id === messageId || Boolean(msg.aliases?.includes(messageId)));
  }, [library, selectedStep]);

  type ResolveMessageKeyResult = {
      ok: boolean;
      messageId?: string;
      messageKey: MessageKey;
      validation?: { ok: boolean; errors: string[] };
      isNew?: boolean;
      errors: string[];
  };

  const resolveMessageKey = useCallback(async (step: GeneratedStep, rawMessageKey: MessageKey): Promise<ResolveMessageKeyResult> => {
      try {
          const res = await fetch('/api/messages/resolve', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                  message_key: rawMessageKey,
                  srcNode: step.srcNode,
                  dstNode: step.dstNode,
                  src: step.src,
                  dst: step.dst,
              }),
          });
          const data: unknown = await res.json().catch(() => ({}));
          const payload =
              data && typeof data === 'object' && !Array.isArray(data) ? (data as Record<string, unknown>) : {};

          const validationRaw =
              payload.validation && typeof payload.validation === 'object' && !Array.isArray(payload.validation)
                  ? (payload.validation as Record<string, unknown>)
                  : undefined;
          const validation =
              validationRaw
                  ? {
                        ok: typeof validationRaw.ok === 'boolean' ? validationRaw.ok : true,
                        errors: Array.isArray(validationRaw.errors)
                            ? validationRaw.errors.filter((item): item is string => typeof item === 'string')
                            : [],
                    }
                  : undefined;

          const resolvedKeyRaw = payload.message_key;
          const resolvedKey =
              resolvedKeyRaw && typeof resolvedKeyRaw === 'object' && !Array.isArray(resolvedKeyRaw)
                  ? (resolvedKeyRaw as MessageKey)
                  : rawMessageKey;

          return {
              ok: res.ok && payload.ok !== false,
              messageId: typeof payload.messageId === 'string' ? payload.messageId : undefined,
              messageKey: resolvedKey,
              validation,
              isNew: typeof payload.isNew === 'boolean' ? payload.isNew : undefined,
              errors: Array.isArray(payload.errors)
                  ? payload.errors.filter((item): item is string => typeof item === 'string')
                  : [],
          };
       } catch (error: unknown) {
           const message =
               typeof error === 'string'
                   ? error
                  : error instanceof Error
                      ? error.message
                      : error && typeof error === 'object' && 'message' in error && typeof (error as { message: unknown }).message === 'string'
                          ? (error as { message: string }).message
                          : 'resolve_failed';
           return { ok: false, messageKey: rawMessageKey, errors: [message] };
       }
  }, []);

  const handleApplyAISequence = async (aiSteps: GeneratedStep[], options?: ApplySequenceOptions) => {
      const requestedMode = options?.mode;
      const applyPreviewEntry =
        options?.previewId ? aiPreviewEntries.find((entry) => entry.id === options.previewId) : null;
      const inferredMode: WorkspaceApplyMode =
        requestedMode ?? (applyPreviewEntry?.previewAction === 'replace' ? 'replace' : 'append');

      if (options?.previewId && applyPreviewEntry?.state === 'applied' && inferredMode === 'append') {
          const proceed = await confirm({
              title: 'Apply draft again?',
              description: 'This draft has already been applied. Apply again and add the same steps to the workspace?',
              confirmText: 'Apply again',
              cancelText: 'Cancel',
          });
          if (!proceed) {
              return;
          }
      }

      if (inferredMode === 'replace' && sequence.length > 0) {
        const prompt = options?.previewId && applyPreviewEntry?.state === 'applied'
          ? `Replace the current flow (${sequence.length} steps) with this draft (${aiSteps.length} steps)? This draft was added before; replacing will overwrite the current flow.`
          : `Replace the current flow (${sequence.length} steps) with this draft (${aiSteps.length} steps)?`;
        const proceed = await confirm({
          title: 'Replace current flow?',
          description: prompt,
          confirmText: 'Replace',
          cancelText: 'Cancel',
          tone: 'danger',
        });
        if (!proceed) return;
      }
      const previewDisplaySteps = options?.previewId ? applyPreviewEntry?.displaySteps : undefined;
      if (previewDisplaySteps?.length) {
        const blocked = previewDisplaySteps.filter(
          (step) => step.applyable === false || step.doc_status === 'stub_invalid' || step.doc_status === 'preview_only',
        ).length;
          if (blocked > 0) {
            applyTraceNotice({
            message: `Cannot apply this draft: ${blocked}/${previewDisplaySteps.length} preview steps are not fully valid/applyable. Fix message_idx/message_key or flow context issues (e.g., response before request) and retry.`,
            tone: 'error',
          });
          return;
        }
      }
      const libraryById = new Map<string, MessageStep>();
      library.forEach((msg) => {
        if (msg.id) {
          libraryById.set(msg.id, msg);
        }
        (msg.aliases || []).forEach((alias) => {
          const trimmed = String(alias || '').trim();
          if (!trimmed) return;
          if (!libraryById.has(trimmed)) {
            libraryById.set(trimmed, msg);
          }
        });
      });
      // Prefer the exact idx map used when the draft was generated (stored in entry.idxEntry).
      // Fallback: mirror backend indexing over the current library (less stable if the library order changes).
      const messageIdxToLibraryId = (() => {
        const map = new Map<string, string>();
        const idxEntryMap = options?.idxEntry?.map ?? applyPreviewEntry?.idxEntry?.map;
        if (idxEntryMap && typeof idxEntryMap === 'object') {
          Object.entries(idxEntryMap).forEach(([idxToken, messageId]) => {
            const idx = String(idxToken).trim();
            const mid = String(messageId ?? '').trim();
            if (!idx || !mid) return;
            map.set(idx, mid);
          });
          return map;
        }

        const limit =
          supportedMessageIdxLimit && supportedMessageIdxLimit > 0 ? supportedMessageIdxLimit : Number.POSITIVE_INFINITY;
        let counter = 0;
        for (const msg of library) {
          const mid = typeof msg?.id === 'string' ? msg.id.trim() : '';
          if (!mid) continue;
          counter += 1;
          map.set(String(counter), mid);
          if (counter >= limit) break;
        }
        return map;
      })();
      const newMessagesForRegistry: {
        id?: string;
        message_key?: GeneratedStep['messageKey'];
        protocol?: string;
        message?: string;
        from?: string;
        to?: string;
        summary?: string;
        validation_errors?: string[];
      }[] = [];

      const resolvedSteps: MessageStep[] = [];
      const blockingIssues: string[] = [];

      for (const [index, step] of aiSteps.entries()) {
        const messageIdxRaw = step.messageIdx ?? step.message_idx;
        const messageKey = step.messageKey ?? step.message_key;
        const idxToken = messageIdxRaw === undefined || messageIdxRaw === null ? '' : String(messageIdxRaw).trim();
        const hasIdx = idxToken.length > 0;
        const hasKey = Boolean(messageKey);
        if (hasIdx && hasKey) {
          // Prefer message_key because it is self-contained; fall back to message_idx if resolve fails.
          console.warn('AI step has both messageIdx and messageKey; preferring messageKey', step);
        }

        const resolvedIdFromIdx = idxToken ? messageIdxToLibraryId.get(idxToken) : undefined;

        let resolvedId: string | undefined = step.messageId ?? step.message_id ?? (!hasIdx ? step.id : undefined);
        let resolvedKey = messageKey;

        if (resolvedKey) {
          const resolved = await resolveMessageKey(step, resolvedKey);
          const isValid =
            Boolean(resolved.ok && resolved.messageId) &&
            (!resolved.validation || resolved.validation.ok !== false);
          if (isValid && resolved.messageId) {
            resolvedId = resolved.messageId;
            resolvedKey = resolved.messageKey;
          } else {
            if (resolvedIdFromIdx) {
              resolvedId = resolvedIdFromIdx;
              resolvedKey = undefined;
            } else {
              const validationErrors = resolved.validation && resolved.validation.ok === false ? resolved.validation.errors : [];
              const errorList = [...validationErrors, ...(resolved.errors || [])].filter(Boolean);
              blockingIssues.push(
                `Step ${index + 1}: invalid message_key (${errorList.join('; ') || 'validation failed'})`,
              );
              continue;
            }
          }
        } else if (!resolvedId && resolvedIdFromIdx) {
          resolvedId = resolvedIdFromIdx;
        }

        if (!resolvedId) {
          blockingIssues.push(`Step ${index + 1}: missing resolvable message_id (unsupported message_idx or invalid message_key).`);
          continue;
        }
        if (idxToken && !resolvedIdFromIdx && !libraryById.has(resolvedId)) {
          blockingIssues.push(`Step ${index + 1}: unsupported message_idx "${idxToken}" (not in supported message_idx_map).`);
          continue;
        }
        if (!resolvedKey && !libraryById.has(resolvedId) && !resolvedIdFromIdx) {
          blockingIssues.push(`Step ${index + 1}: message_id "${resolvedId}" is not in the library and no valid message_key was provided.`);
          continue;
        }

        const libraryMsg = libraryById.get(resolvedId);
        const inferredProtocol =
          step.protocol ||
          resolvedKey?.protocol ||
          (typeof resolvedId === 'string' && resolvedId.split('.').length >= 2 ? resolvedId.split('.')[1] : '') ||
          'Unknown';

        if (!libraryMsg) {
          // Fallback: create a stub so the flow stays intact
          const srcNode = step.srcNode ?? step.src_node;
          const dstNode = step.dstNode ?? step.dst_node;
          const src = step.src || srcNode || resolvedKey?.from || 'Unknown';
          const dst = step.dst || dstNode || resolvedKey?.to || 'Unknown';
          const messageName = step.label || resolvedKey?.message || resolvedId;
          const canRegisterStub =
            resolvedKey != null && typeof resolvedKey === 'object' && !Array.isArray(resolvedKey);
          const docStatus: MessageStep['docStatus'] = canRegisterStub ? 'stub' : 'stub_invalid';
          const comment = canRegisterStub
            ? 'AI stub message (no IE schema yet)'
            : 'Message definition missing from library (reload the truth library).';
          const librarySource: MessageStep['librarySource'] = canRegisterStub ? 'ai_stub' : 'core';
          const stubStep: MessageStep = {
            id: `step-${Date.now()}-${index}`,
            type: 'message',
            stepNumber: index + 1,
            protocol: inferredProtocol,
            messageName,
            direction: 'uplink',
            source: src,
            target: dst,
            messageId: resolvedId,
            mandatoryIEs: [],
            optionalIEs: [],
            isEnabled: true,
            summary: step.summary,
            comment,
            librarySource,
            docStatus,
          };
          if (canRegisterStub) {
            newMessagesForRegistry.push({
              id: resolvedId,
              message_key: resolvedKey,
              protocol: inferredProtocol,
              message: messageName,
              from: srcNode || resolvedKey?.from || src,
              to: dstNode || resolvedKey?.to || dst,
              summary: step.summary,
            });
          }
          resolvedSteps.push(stubStep);
          continue;
        }

        const newStep: MessageStep = JSON.parse(JSON.stringify(libraryMsg));
        newStep.id = `step-${Date.now()}-${index}`;
        newStep.messageId = resolvedId;
        newStep.stepNumber = index + 1;
        newStep.mandatoryIEs = markDefaultValueSource(newStep.mandatoryIEs);
        newStep.optionalIEs = markDefaultValueSource(newStep.optionalIEs);
        const srcNode = step.srcNode ?? step.src_node;
        const dstNode = step.dstNode ?? step.dst_node;
        newStep.source = step.src || srcNode || newStep.source;
        newStep.target = step.dst || dstNode || newStep.target;
        newStep.librarySource = libraryMsg.librarySource || 'core';
        newStep.docStatus = libraryMsg.docStatus || 'rich';

        const overrideLookup = buildIEOverrideLookup(step.ie_values || null);
        if (overrideLookup) {
          newStep.mandatoryIEs = applyOverridesToNodes(newStep.mandatoryIEs, overrideLookup, [], 'ai');
          newStep.optionalIEs = applyOverridesToNodes(newStep.optionalIEs, overrideLookup, [], 'ai');
        }

        resolvedSteps.push(newStep);
      }

      let generatedSteps = resolvedSteps;
      if (options?.previewId && inferredMode === 'append') {
        const procedureInstanceId = `proc-ai-${options.previewId}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
        const title = (applyPreviewEntry?.title || 'AI procedure').trim() || 'AI procedure';
        generatedSteps = generatedSteps.map((step) => ({
          ...step,
          procedureInstanceId,
          procedureTitle: title,
          procedureSource: 'ai',
        }));
      }

      if (blockingIssues.length) {
        const preview = blockingIssues.slice(0, 4).join(' | ');
        applyTraceNotice({
          message: `Cannot apply this draft: ${preview}${blockingIssues.length > 4 ? ` (+${blockingIssues.length - 4} more)` : ''}`,
          tone: 'error',
        });
        return;
      }

      if (!generatedSteps.length) {
        applyTraceNotice({
          message: 'No steps were applied.',
          tone: 'error',
        });
        return;
      }

      if (inferredMode === 'replace' && sequence.length) {
        try {
          setReplaceUndoSnapshot({
            id: `replace-${Date.now()}`,
            createdAt: new Date().toISOString(),
            sequence: JSON.parse(JSON.stringify(sequence)) as TestStep[],
            selectedStepId,
            selectedProcedureInstanceId,
            caseName,
            caseDescription,
            useInstanceLanes,
            instanceRoleMap,
          });
          setReplaceUndoSaveState({ status: 'idle' });
        } catch {
          // If snapshotting fails, still proceed with replace.
          setReplaceUndoSnapshot(null);
          setReplaceUndoSaveState({ status: 'idle' });
        }
      }
      if (inferredMode === 'replace') {
        setInstanceRoleMap(null);
      }

      const nextAppliedStepCount = inferredMode === 'replace' ? generatedSteps.length : sequence.length + generatedSteps.length;
      clearFlowHistory();
      setSequence((prev) => {
          if (inferredMode === 'replace') {
            return generatedSteps.map((step, idx) => ({
              ...step,
              stepNumber: idx + 1,
            }));
          }
          const baseLength = prev.length;
          const appended = generatedSteps.map((step, idx) => ({
              ...step,
              stepNumber: baseLength + idx + 1,
          }));
          return [...prev, ...appended];
      });
      if (newMessagesForRegistry.length) {
        if (!token) {
          applyTraceNotice({
            message: 'Sign in to save AI-generated pending messages into the review queue. The flow was applied, but the pending queue was not updated.',
            tone: 'warning',
          });
        } else {
        try {
          const resp = await fetch('/api/messages/ai/register', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
            body: JSON.stringify({ messages: newMessagesForRegistry }),
          });
          if (!resp.ok) {
            const text = await resp.text().catch(() => '');
            throw new Error(text || `HTTP ${resp.status}`);
          }
          await handleReloadLibrary();
        } catch (e) {
          console.warn('Failed to register AI stub messages', e);
          applyTraceNotice({
            message: 'Flow applied, but saving pending messages to the review queue failed. You can retry by reloading the library.',
            tone: 'warning',
          });
        }
        }
      }
      if (options?.previewId) {
        setAIPreviewEntries((prev) =>
          prev.map((entry) =>
            entry.id === options.previewId
              ? {
                  ...entry,
                  state: 'applied',
                  updatedAt: new Date().toISOString(),
                  revision: (entry.revision || 1) + 1,
                  appliedAtStepCount: nextAppliedStepCount,
                  meta: { ...(entry.meta || {}), state: 'applied', applied_at_step_count: nextAppliedStepCount },
                }
              : entry,
          ),
        );
      }
      if (onModeChange) onModeChange('build');
      setFocusedMessageId(null);
  };

  type OptimizationSuggestionInput = OptimizationSuggestion & { messageId?: string; step_id?: string; stepId?: string };

  const handleApplyOptimization = (suggestions: OptimizationSuggestionInput[]) => {
      if (!Array.isArray(suggestions) || !suggestions.length) return;
      const stepLookup = workspaceSteps.reduce<Record<string, string>>((acc, step) => {
          if (step.id) {
              acc[String(step.id)] = step.id;
          }
          if (step.messageId) {
              acc[String(step.messageId)] = step.id;
          }
          return acc;
      }, {});
      const overrideTargets = suggestions.reduce<Record<string, Record<string, string>>>((acc, sug) => {
          if (!sug?.overrides || !Object.keys(sug.overrides).length) {
              return acc;
          }
          const candidateKeys = [
              sug.uid,
              sug.message_id,
              sug.messageId,
              sug.step_id,
              sug.stepId,
          ]
              .map((value) => (value === undefined || value === null ? undefined : String(value)))
              .filter(Boolean) as string[];
          const matchedKey = candidateKeys.find((key) => key && stepLookup[key]);
          if (matchedKey) {
              acc[stepLookup[matchedKey]] = sug.overrides;
          }
          return acc;
      }, {});
      if (!Object.keys(overrideTargets).length) return;

      editSequence((prev) =>
          prev.map((step) => {
              if (step.type !== 'message') return step;
              const overrides = overrideTargets[step.id];
              if (!overrides) return step;
               const lookup = buildLookupFromLabelMap(overrides);
               if (!lookup) return step;
               const msgStep = step as MessageStep;
               return {
                   ...msgStep,
                  mandatoryIEs: applyOverridesToNodes(msgStep.mandatoryIEs, lookup, [], 'ai'),
                  optionalIEs: applyOverridesToNodes(msgStep.optionalIEs, lookup, [], 'ai'),
               };
           }),
       );
  };

  // Heuristically mark applied drafts as stale when the workspace diverges significantly
  useEffect(() => {
    const workspaceStepCount = sequence.length;
    const thresholdFor = (appliedCount: number) => Math.max(3, Math.ceil(appliedCount * 0.3));
    setAIPreviewEntries((prev) =>
      prev.map((entry) => {
        if (entry.state !== 'applied' && entry.state !== 'stale') return entry;
        if (typeof entry.appliedAtStepCount !== 'number') return entry;
        const delta = Math.abs(workspaceStepCount - entry.appliedAtStepCount);
        const shouldBeStale = delta >= thresholdFor(entry.appliedAtStepCount);
        if (shouldBeStale && entry.state !== 'stale') {
          const nextState: AIPreviewEntry['state'] = 'stale';
          return {
            ...entry,
            state: nextState,
            meta: { ...(entry.meta || {}), state: nextState, applied_at_step_count: entry.appliedAtStepCount },
          };
        }
        if (!shouldBeStale && entry.state === 'stale') {
          const nextState: AIPreviewEntry['state'] = 'applied';
          return {
            ...entry,
            state: nextState,
            meta: { ...(entry.meta || {}), state: nextState, applied_at_step_count: entry.appliedAtStepCount },
          };
        }
        return entry;
      }),
    );
  }, [sequence.length]);

  useEffect(() => {
      if (!token) {
          setAIPreviewEntries([]);
          setActivePreviewId(null);
          setAIPreviewMode('workspace');
          return;
      }
      let cancelled = false;
      const fetchPreviews = async () => {
          try {
              const res = await fetch(`/api/ai/previews?conversationId=${encodeURIComponent(conversationId)}`, {
                  headers: {
                      Authorization: `Bearer ${token}`,
                  },
              });
              if (!res.ok) {
                  const text = await res.text();
                  throw new Error(text || 'Failed to load preview history');
              }
              const data = await res.json();
              if (!cancelled && Array.isArray(data.entries)) {
                  const normalized = data.entries.map(normalizePreviewEntry);
                  setAIPreviewEntries(normalized);
                  if (normalized.length) {
                      setActivePreviewId(normalized[normalized.length - 1].id);
                      setAIPreviewMode('ai');
                  }
              }
          } catch (error) {
              if (!cancelled) {
                  console.warn('Failed to load preview history', error);
              }
          }
      };
      fetchPreviews();
      return () => {
          cancelled = true;
      };
  }, [token, conversationId]);

  useEffect(() => {
      setAIPreviewEntries([]);
      setActivePreviewId(null);
      setFocusedMessageId(null);
      setAIPreviewMode('workspace');
      setReplaceUndoSnapshot(null);
      setReplaceUndoSaveState({ status: 'idle' });
      setPendingSelectionForChat(undefined);
      setChatFocusMessageId(null);
      setSelectionMode('focus');
      setFocusDrivenSelection(null);
      setSelectionDrawerHidden(false);
      setCurrentSelection(null);
      setSelectionMessageStep(null);
      setSelectionGeneratedStep(null);
      setLatestExplanations([]);
      setChatPromptSuggestion(null);
      setRecentSelections([]);
      applyTraceNotice(null);
  }, [conversationId, applyTraceNotice]);

  useEffect(() => {
      if (!focusedMessageId) {
          setSelectionMessageStep(null);
          setSelectionGeneratedStep(null);
          setFocusDrivenSelection(null);
          return;
      }
      if (aiPreviewMode === 'workspace') {
          const index = workspaceSteps.findIndex(
              (step) => step.id === focusedMessageId || step.messageId === focusedMessageId,
          );
          if (index === -1) {
              setSelectionMessageStep(null);
              setFocusDrivenSelection(null);
              return;
          }
          const step = workspaceSteps[index];
          const baseLabel = step.messageName || step.summary || step.comment || 'Message';
          const label = `${index + 1}. ${baseLabel}`;
          const focusHint = `Explain what happens during step "${baseLabel}" (index ${index + 1}) and how it connects to the surrounding messages.`;
          setSelectionMessageStep(step);
          setSelectionGeneratedStep(null);
          setFocusDrivenSelection({
              id: `focus-workspace-${index}`,
              modeHint: 'focus',
              source: 'workspace',
              title: label,
              items: [
                  {
                      kind: 'message_step',
                      source: 'workspace',
                      index,
                      label,
                      messageId: step.messageId || step.id,
                      stepUid: step.id,
                      focusHint,
                  },
              ],
          });
          return;
      }
      if (!currentPreviewEntry) {
          setSelectionMessageStep(null);
          setSelectionGeneratedStep(null);
          setFocusDrivenSelection(null);
          return;
      }
      const steps = currentPreviewEntry.steps || [];
      const index = steps.findIndex((step) => step.id === focusedMessageId);
      if (index === -1) {
          setSelectionGeneratedStep(null);
          setFocusDrivenSelection(null);
          return;
      }
      const step = steps[index];
      const labelText = step.label || step.summary || 'Message';
      const label = `${index + 1}. ${labelText}`;
          const focusHint = `Explain the AI-generated step "${labelText}" (index ${index + 1}) and how it relates to adjacent preview steps.`;
          const template = buildMessageFromLibrary(step.id, step.ie_values);
          setSelectionMessageStep(template);
          setSelectionGeneratedStep(step);
          setFocusDrivenSelection({
              id: `focus-preview-${index}`,
              modeHint: 'focus',
              source: 'ai_preview',
              previewId: currentPreviewEntry.id,
              title: label,
              items: [
              {
                  kind: 'message_step',
                  source: 'ai_preview',
                  previewId: currentPreviewEntry.id,
                  index,
                  label,
                  messageId: step.id,
                  stepUid: step.id,
                  focusHint,
              },
          ],
      });
  }, [focusedMessageId, aiPreviewMode, sequence, currentPreviewEntry, workspaceSteps, buildMessageFromLibrary]);

  useEffect(() => {
      if (!focusDrivenSelection) {
          if (selectionMode === 'focus') {
              setCurrentSelection(null);
          }
          return;
      }
      if (selectionMode === 'focus') {
          setCurrentSelection(focusDrivenSelection);
          applyTraceNotice(null);
      }
  }, [focusDrivenSelection, selectionMode, applyTraceNotice]);

  const persistPreviewEntry = async (entry: AIPreviewEntry): Promise<PersistedPreviewResult> => {
      if (!token) return { entry, persisted: false, errorMessage: 'Not authenticated' };
      const { isPending: _pending, syncError: _syncError, ...payloadEntry } = entry;
      try {
          const res = await fetch('/api/ai/previews', {
              method: 'POST',
              headers: {
                  'Content-Type': 'application/json',
                  Authorization: `Bearer ${token}`,
              },
              body: JSON.stringify({
                  conversationId,
                  entry: payloadEntry,
              }),
          });
          if (!res.ok) {
              const text = await res.text();
              throw new Error(text || 'Failed to persist preview entry');
          }
          const data = await res.json();
          if (data?.entry) {
              return { entry: normalizePreviewEntry(data.entry), persisted: true };
          }
          return { entry, persisted: true };
      } catch (error: unknown) {
          console.warn('Failed to persist preview entry', error);
          const message =
              typeof error === 'string'
                  ? error
                  : error instanceof Error
                      ? error.message
                      : error && typeof error === 'object' && 'message' in error && typeof (error as { message: unknown }).message === 'string'
                          ? (error as { message: string }).message
                          : 'Failed to persist preview entry';
          return { entry, persisted: false, errorMessage: message };
      }
  };

  const applyPreviewPersistResult = useCallback(
      (pendingId: string, result: PersistedPreviewResult) => {
          const originalEntry = pendingPreviewPayloadRef.current.get(pendingId);
          if (result.persisted) {
              pendingPreviewPayloadRef.current.delete(pendingId);
          }
          setAIPreviewEntries((prev) => {
              if (result.persisted) {
                  const filtered = prev.filter(
                      (item) => item.id !== pendingId && item.id !== result.entry.id,
                  );
                  return [...filtered, { ...result.entry, isPending: false, syncError: undefined }];
              }
              return prev.map((item) =>
                  item.id === pendingId
                      ? { ...item, isPending: false, syncError: result.errorMessage || 'Failed to sync preview entry' }
                      : item,
              );
          });
          if (result.persisted) {
              const newId = result.entry.id;
              const idMapping = buildStepIdMapping(originalEntry, result.entry);
              if (newId !== pendingId) {
                  setActivePreviewId(newId);
              }
              setCurrentSelection((prev) => {
                  const rewritten = rewriteSelectionPreviewLinks(prev, pendingId, newId, idMapping);
                  return (rewritten === undefined ? prev : rewritten) as PreviewSelection | null;
              });
              setFocusDrivenSelection((prev) => {
                  const rewritten = rewriteSelectionPreviewLinks(prev, pendingId, newId, idMapping);
                  return (rewritten === undefined ? prev : rewritten) as PreviewSelection | null;
              });
              setPendingSelectionForChat((prev) => {
                  const rewritten = rewriteSelectionPreviewLinks(prev, pendingId, newId, idMapping);
                  if (rewritten === undefined) return prev;
                  return rewritten || undefined;
              });
              setFocusedMessageId((prev) => {
                  if (!prev || aiPreviewMode !== 'ai') return prev;
                  if (idMapping.has(prev)) {
                      return idMapping.get(prev) || prev;
                  }
                  return newId !== pendingId ? null : prev;
              });
          }
      },
      [aiPreviewMode, setActivePreviewId],
  );

  const handlePreviewFlow = async (entry: AIPreviewEntry) => {
      if (!token) {
          console.warn('Preview flow requires authentication');
          return;
      }
      const incomingEntry: AIPreviewEntry = {
          ...entry,
          previewAction: entry.previewAction ?? null,
          basePreviewId: entry.basePreviewId ?? null,
      };
      let mergedEntry: AIPreviewEntry = incomingEntry;
      setAIPreviewEntries((prev) => {
          const existing = prev.find((item) => item.id === incomingEntry.id);
          if (existing) {
              const baseCreatedAt = existing.createdAt;
              const mergedBasePreviewId = incomingEntry.basePreviewId ?? existing.basePreviewId ?? existing.id ?? null;
              const mergedAction = incomingEntry.previewAction ?? existing.previewAction ?? null;
              const nextRevision = (existing.revision || 1) + 1;
              if (incomingEntry.previewAction === 'append') {
                  mergedEntry = {
                      ...existing,
                      ...incomingEntry,
                      previewAction: mergedAction,
                      basePreviewId: mergedBasePreviewId,
                      steps: [...existing.steps, ...incomingEntry.steps],
                      createdAt: baseCreatedAt,
                      updatedAt: new Date().toISOString(),
                      revision: nextRevision,
                      state: 'edited',
                  };
              } else if (incomingEntry.previewAction === 'replace') {
                  mergedEntry = {
                      ...existing,
                      ...incomingEntry,
                      previewAction: mergedAction,
                      basePreviewId: mergedBasePreviewId,
                      createdAt: baseCreatedAt,
                      updatedAt: new Date().toISOString(),
                      revision: nextRevision,
                      state: 'edited',
                  };
              } else {
                  mergedEntry = {
                      ...existing,
                      ...incomingEntry,
                      previewAction: mergedAction,
                      basePreviewId: mergedBasePreviewId,
                      steps: existing.steps,
                      createdAt: baseCreatedAt,
                      updatedAt: new Date().toISOString(),
                      revision: nextRevision,
                      state: existing.state,
                  };
              }
          } else {
              mergedEntry = {
                  ...incomingEntry,
                  createdAt: incomingEntry.createdAt || new Date().toISOString(),
                  updatedAt: incomingEntry.updatedAt || incomingEntry.createdAt || new Date().toISOString(),
                  revision: incomingEntry.revision || 1,
                  state: incomingEntry.state || 'new',
              };
          }
          const pendingEntry: AIPreviewEntry = { ...mergedEntry, isPending: true, syncError: undefined };
          pendingPreviewPayloadRef.current.set(pendingEntry.id, mergedEntry);
          const filtered = prev.filter((item) => item.id !== pendingEntry.id);
          return [...filtered, pendingEntry];
      });
      setActivePreviewId(incomingEntry.id);
      setAIPreviewMode('ai');
      try {
          const payload = pendingPreviewPayloadRef.current.get(incomingEntry.id) || mergedEntry;
          payload.meta = {
              ...(payload.meta || {}),
              revision: payload.revision,
              state: payload.state,
              updated_at: payload.updatedAt,
          };
          const result = await persistPreviewEntry(payload);
          applyPreviewPersistResult(incomingEntry.id, result);
      } catch (error) {
          console.warn('Failed to persist preview entry', error);
      }
  };

const handleAppendPreviewToActiveDraft = async (entry: AIPreviewEntry) => {
    if (isReadOnly) return;
    const target = currentPreviewEntry;
    if (!target) {
        // No active draft: fall back to selecting this entry as active
          handlePreviewSelected(entry);
        return;
    }
    const timestamp = Date.now();
    const nextSteps = (entry.steps || []).map((step, idx) => ({
        ...step,
        id: `${step.id || 'step'}-append-${timestamp}-${idx}`,
        messageId: step.id,
    }));
    const merged: AIPreviewEntry = {
        ...entry,
        id: target.id,
        title: target.title || entry.title,
        previewAction: 'append',
        basePreviewId: entry.id || entry.basePreviewId || target.basePreviewId || target.id,
        steps: cloneGeneratedSteps(nextSteps),
        source: target.source,
        sourceMessageId: target.sourceMessageId,
        sourceMessageIndex: target.sourceMessageIndex,
        attachments: target.attachments,
        meta: entry.meta || target.meta,
      };
      await handlePreviewFlow(merged);
  };

  const handleBranchPreview = async (entry: AIPreviewEntry) => {
      if (isReadOnly) return;
      const branchedId = entry.id ? `${entry.id}-branch-${Date.now()}` : `branch-${Date.now()}`;
      const timestamp = Date.now();
      const nextSteps = (entry.steps || []).map((step, idx) => ({
          ...step,
          id: `${step.id || 'step'}-branch-${timestamp}-${idx}`,
          messageId: step.messageId || step.id,
      }));
      const cloned: AIPreviewEntry = {
          ...entry,
          id: branchedId,
          title: entry.title ? `${entry.title} (branch)` : 'Branched draft',
          previewAction: 'replace',
          basePreviewId: entry.id || entry.basePreviewId || null,
          createdAt: new Date().toISOString(),
          steps: cloneGeneratedSteps(nextSteps),
          isPending: false,
          syncError: undefined,
      };
      await handlePreviewFlow(cloned);
  };

  const handleRetryPreviewPersist = async (entry: AIPreviewEntry) => {
      if (!token) {
          console.warn('Preview flow requires authentication');
          return;
      }
      setAIPreviewEntries((prev) =>
          prev.map((item) =>
              item.id === entry.id ? { ...item, isPending: true, syncError: undefined } : item,
          ),
      );
      pendingPreviewPayloadRef.current.set(entry.id, entry);
      const result = await persistPreviewEntry(entry);
      applyPreviewPersistResult(entry.id, result);
  };

  const handlePreviewSelected = (entry: AIPreviewEntry) => {
      setActivePreviewId(entry.id);
      setAIPreviewMode('ai');
      // Keep chat context untouched; just clear trace notices
      applyTraceNotice(null);
      if (historyFocusTimerRef.current) {
          window.clearTimeout(historyFocusTimerRef.current);
      }
      if (entry.sourceMessageId) {
          setChatFocusMessageId(entry.sourceMessageId);
      }
  };

  const handleClearPreviewHistory = async () => {
      if (!token) {
          console.warn('Preview history requires authentication');
          return;
      }
      setAIPreviewEntries([]);
      setActivePreviewId(null);
      setFocusedMessageId(null);
      setAIPreviewMode('workspace');
      pendingPreviewPayloadRef.current.clear();
      try {
          await fetch(`/api/ai/previews?conversationId=${encodeURIComponent(conversationId)}`, {
              method: 'DELETE',
              headers: { Authorization: `Bearer ${token}` },
          });
      } catch (error) {
          console.warn('Failed to clear preview history', error);
      }
  };

  const aiPanel = (
        <AIView
          observationChat={observationChat}
          qaOnly={observationMode}
          isReadOnly={isReadOnly}
          sequence={sequence}
          caseId={currentCaseId}
          caseRevision={savedCaseRevision}
          captureSelection={selectedStep?.type === 'message' && selectedStep.capture?.assetId ? selectedStep : null}
          caseName={caseName}
          caseDescription={caseDescription}
          conversationId={conversationId}
          activeConversation={activeConversation}
          focusedMessageId={focusedMessageId}
          currentSelection={currentSelection}
          selectionMessageStep={selectionMessageStep}
          selectionGeneratedStep={selectionGeneratedStep}
          selectionMode={selectionMode}
          selectionPanelSource={selectionPanelSource}
          showSelectionDetail={shouldShowSelectionDetail}
          latestExplanations={latestExplanations}
          traceNotice={traceNotice}
          recentSelections={recentSelections}
          libraryError={libraryError}
          libraryLoading={libraryLoading}
          pendingSelectionForChat={pendingSelectionForChat}
          chatFocusMessageId={chatFocusMessageId}
          chatPromptSuggestion={chatPromptSuggestion}
          persistQueueHandle={persistQueueHandle}
          onOpenConversationDrawer={onOpenConversationDrawer}
          onOpenPreview={() => onModeChange?.('preview')}
          aiPreviews={aiPreviewEntries}
          activePreviewId={activePreviewId}
          previewMode={aiPreviewMode}
          currentPreviewEntry={currentPreviewEntry}
          onPreviewModeChange={setAIPreviewMode}
          onPreviewFlow={handlePreviewFlow}
          onApplySequence={handleApplyAISequence}
          onPreviewSelected={handlePreviewSelected}
          onAppendToActiveDraft={handleAppendPreviewToActiveDraft}
          onReplaceDraft={handlePreviewFlow}
          onBranchDraft={handleBranchPreview}
          onRetryPersist={handleRetryPreviewPersist}
          onSaveToShelf={handleSavePreviewToShelf}
          handleFocusChange={handleFocusChange}
          handlePromptSuggestionConsumed={handlePromptSuggestionConsumed}
          onSelectionOverride={handleSelectionOverride}
          onRequestPrompt={handlePromptFromDetail}
          onTraceSelectionRequest={handleTraceSelectionRequest}
          onActionNotice={applyTraceNotice}
          onRecentSelection={handleRestoreRecentSelection}
          onReloadLibrary={handleReloadLibrary}
          onExplanationsUpdate={setLatestExplanations}
          highlightedStepIds={traceHighlightIds}
          setPendingSelectionForChat={setPendingSelectionForChat}
          setChatFocusMessageId={setChatFocusMessageId}
          onQueueSyncedChange={onQueueSyncedChange}
        />
      );
  const procedurePanel = (
      <Suspense fallback={<div className="flex h-full items-center justify-center text-sm text-gray-500">Loading procedures…</div>}>
        <LazyProcedureMode onInsertToCase={(steps, title) => { insertProcedureIntoSequence({ id: `spec-${Date.now()}`, title, steps, source: 'public' }); onModeChange?.('build'); }} />
      </Suspense>
    );

  const showBuildSidebar = viewMode === 'build' && isDesktopViewport && buildFocusMode === 'split' && sidebarVisible;
  const showBuildProps =
    viewMode === 'build' &&
    isDesktopViewport &&
    (buildFocusMode === 'props' || ((buildFocusMode === 'split' || buildFocusMode === 'preview') && propsVisible && (Boolean(selectedStep) || Boolean(flowNotesScope))));
  const showBuildFlow =
    viewMode === 'build' &&
    !(isMobileViewport && buildFocusMode === 'preview') &&
    (buildFocusMode !== 'props' || !isDesktopViewport);
  const showBuildDraftPreview = viewMode === 'build' && buildFocusMode === 'preview';
  const draftEditorVisible = showBuildDraftPreview && showBuildProps;
  const draftNoteOwnerId = isFlowNote(highlightedNote)
    ? highlightedNote.procedureInstanceId ?? null
    : flowNotesScope?.kind === 'procedure' ? flowNotesScope.id : flowNotesScope?.kind === 'case' ? null : undefined;
  const draftNoteOwnerTitle = typeof draftNoteOwnerId === 'string'
    ? `${sequence.find(step => step.procedureInstanceId === draftNoteOwnerId)?.procedureTitle || 'Procedure'} notes`
    : caseName ? `${caseName} notes` : 'Case notes';

  return (
    <>
    {descriptionSession && descriptionSessionCurrent && <CaptureDescriptionDialog session={descriptionSession} resolveScope={descriptionSession.resolveScope}
      onApply={applyReviewedDescriptions} onClose={() => { setDescriptionSession(null); descriptionTrigger.current?.focus(); }} />}
    <RetainedMode name="ai" active={viewMode === 'ai'}>
      <Suspense fallback={<WorkspaceLoading label="Loading AI workspace…" />}>{aiPanel}</Suspense>
    </RetainedMode>
    <RetainedMode name="procedure" active={viewMode === 'procedure'}>{procedurePanel}</RetainedMode>
    {viewMode === 'admin' && <AdminView token={token} user={user} adminSection={adminSection} setAdminSection={setAdminSection} />}
    <div hidden={viewMode === 'ai' || viewMode === 'procedure' || viewMode === 'admin'} className={clsx('h-full bg-background overflow-hidden', ['build', 'preview', 'truth'].includes(viewMode) ? 'flex flex-1 min-w-0' : 'hidden')}>
      {showBuildSidebar && (
        <div className="shrink-0" style={{ width: sidebarWidth }}>
          <Sidebar
            className="w-full border-r-0"
            library={library}
            onAddStep={handleAddStep}
            procedures={shelfItems}
            procedureLibraryOwned={procedureLibraryOwned}
            procedureLibraryPublic={procedureLibraryPublic}
            onInsertProcedure={handleInsertShelfProcedure}
            onInsertLibraryProcedure={handleInsertLibraryProcedure}
            onAIReviewLibraryProcedure={handleAIReviewLibraryProcedure}
            aiReviewLoadingCaseId={aiReviewLoadingCaseId}
            onSubmitLibraryProcedureForReview={handleSubmitLibraryProcedureForReview}
            submitReviewLoadingCaseId={submitReviewLoadingCaseId}
            onDeleteProcedure={removeShelfItem}
            onRenameProcedure={handleRenameShelfProcedure}
            onSaveCurrentCaseToShelf={handleSaveCurrentCaseToShelf}
            onRefreshProcedureLibrary={refreshProcedureLibrary}
            procedureLibraryLoading={procedureLibraryLoading}
            procedureLibraryError={procedureLibraryError}
            onBrowsePublicProcedures={() => setPublicProceduresModalOpen(true)}
            onViewSpecProcedure={() => onModeChange?.('procedure')}
          />
        </div>
      )}
      {viewMode === 'build' && isDesktopViewport && buildFocusMode === 'split' && sidebarVisible && (
        <div
          className="group relative w-3 cursor-col-resize z-20 select-none touch-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/30 focus-visible:ring-inset"
          role="separator"
          aria-label="Resize library panel"
          aria-orientation="vertical"
          aria-valuenow={Math.round(sidebarWidth)}
          aria-valuemin={220}
          aria-valuemax={420}
          tabIndex={0}
          title="Drag or use arrow keys to resize"
          onPointerDown={startResize('sidebar')}
          onKeyDown={handleResizeKeyDown('sidebar')}
        >
          <div className="absolute inset-y-0 left-1/2 w-1 -translate-x-1/2 bg-slate-200 transition-all duration-150 group-hover:w-1.5 group-hover:bg-blue-400" />
        </div>
      )}

      <div className="flex-1 flex flex-col min-w-0 bg-gray-50/30">
        {replaceUndoBanner}

        <div ref={buildWorkspaceRef} className="flex-1 flex min-w-0 overflow-hidden">
          <RetainedMode name="build" active={viewMode === 'build' && !(isMobileViewport && showBuildDraftPreview) && !expandedDraftPreview} direction={showBuildDraftPreview ? 'column' : 'row'}
            style={showBuildDraftPreview && isDesktopViewport ? { flex: `0 0 ${draftEditorWidth}px` } : undefined}>
            <>
              {showBuildFlow && (
                <div
                  className={clsx(
                    'studio-build-pane flex flex-col min-w-0',
                    draftEditorVisible ? 'shrink-0' : 'flex-1 min-h-0',
                    showBuildProps && isDesktopViewport && !draftEditorVisible ? 'border-r border-gray-200' : '',
                  )}
                >
                  <div className="studio-build-toolbar flex flex-col items-stretch px-4 py-3 border-b border-gray-200 bg-white shrink-0 gap-2 sm:px-6 sm:py-4 sm:gap-3">
                    <div className="flex-1 min-w-0">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <input
                          type="text"
                          value={caseName}
                          onChange={(e) => setCaseName(e.target.value)}
                          placeholder="Enter Case Name..."
                          aria-label="Case name"
                          className="min-w-0 flex-1 text-lg font-semibold text-gray-900 tracking-tight border-none focus:ring-0 focus-visible:ring-2 focus-visible:ring-blue-500/30 rounded-md p-0 placeholder-gray-400"
                        />
                      </div>
                      <details className="group mt-1 min-w-0">
                        <summary
                          className="inline-flex min-h-8 max-w-full cursor-pointer list-none items-center gap-1.5 rounded px-1 text-xs text-gray-500 transition-colors hover:text-gray-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/30 [&::-webkit-details-marker]:hidden"
                          title="Edit case context"
                        >
                          <FileText className="h-3.5 w-3.5 shrink-0" />
                          <span>Context</span>
                          {caseDescription.trim() && <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-blue-500" />}
                          <ChevronDown className="h-3.5 w-3.5 text-gray-400 transition-transform group-open:rotate-180" />
                        </summary>
                        <textarea
                          value={caseDescription}
                          onChange={(e) => setCaseDescription(e.target.value)}
                          placeholder="Add context for this case"
                          aria-label="Case context"
                          rows={3}
                          className="mt-2 block min-h-20 max-h-40 w-full resize-y rounded-md border border-gray-200 bg-gray-50/60 px-3 py-2 text-sm leading-5 text-gray-700 placeholder:text-gray-400 focus:border-blue-400 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-500/20"
                        />
                      </details>
                      {walkthroughs && setWalkthroughs && <details className="mt-1 min-w-0">
                        <summary className="min-h-8 cursor-pointer px-1 py-1.5 text-xs text-slate-600 hover:text-slate-900">Walkthroughs</summary>
                        <div className="max-h-[40vh] overflow-y-auto border-t border-slate-100 px-1 py-2">
                          <WalkthroughEditor key={conversationId} guides={walkthroughs} steps={sequence}
                            recordingId={walkthroughSource?.recordingId} edit={editWalkthroughs}
                            onImportProposal={walkthroughSource && token ? importWalkthroughProposal : undefined}
                            onRebindSource={walkthroughSource && token && setWalkthroughSource ? rebindWalkthroughSource : undefined} />
                        </div>
                      </details>}
                      {!showBuildDraftPreview && <p className="mt-1 text-xs text-gray-500">
                        Edit this flow; changes appear in Preview.
                      </p>}
                    </div>
                    <div className="flex flex-wrap items-center gap-1 shrink-0 sm:gap-2">
                      <button type="button" aria-label="Open case notes" title="Flow notes" aria-expanded={flowNotesScope?.kind === 'case'} onClick={() => flowNotesScope?.kind === 'case' ? closeBuildNotes() : openBuildNotes({ kind: 'case' })} className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-gray-500 transition-colors hover:bg-gray-50 hover:text-gray-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/30 aria-expanded:bg-blue-50 aria-expanded:text-blue-700 sm:h-9 sm:w-9"><FileText className="h-4 w-4" aria-hidden="true" /></button>
                      <div className="flex items-center gap-0.5" role="group" aria-label="Flow edit history">
                        <button type="button" onClick={undoFlow} disabled={!canUndo}
                          aria-label="Undo flow edit" title="Undo flow edit · Ctrl/⌘ Z"
                          className="flex h-8 w-8 items-center justify-center rounded-md text-gray-500 transition-colors hover:bg-gray-50 hover:text-gray-800 disabled:cursor-not-allowed disabled:text-gray-300 disabled:hover:bg-transparent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/30 sm:h-9 sm:w-9">
                          <Undo2 className="h-4 w-4" aria-hidden="true" />
                        </button>
                        <button type="button" onClick={redoFlow} disabled={!canRedo}
                          aria-label="Redo flow edit" title="Redo flow edit · Ctrl/⌘ Shift Z"
                          className="flex h-8 w-8 items-center justify-center rounded-md text-gray-500 transition-colors hover:bg-gray-50 hover:text-gray-800 disabled:cursor-not-allowed disabled:text-gray-300 disabled:hover:bg-transparent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/30 sm:h-9 sm:w-9">
                          <Redo2 className="h-4 w-4" aria-hidden="true" />
                        </button>
                      </div>
                      {isMobileViewport && (
                        <>
                          <button
                            type="button"
                            onClick={() => setLibraryDrawerOpen(true)}
                            className="rounded-md border border-gray-200 bg-white px-3 py-2 text-xs font-semibold text-gray-700 hover:bg-gray-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/30 focus-visible:ring-offset-1"
                            title="Open message library"
                          >
                            Library
                          </button>
                          <button
                            type="button"
                            onClick={() => setPropsDrawerOpen(true)}
                            className="rounded-md border border-gray-200 bg-white px-3 py-2 text-xs font-semibold text-gray-700 hover:bg-gray-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/30 focus-visible:ring-offset-1"
                            title="Open properties"
                          >
                            Properties
                          </button>
                          <button
                            type="button"
                            onClick={openDraftPreview}
                            className={clsx(
                              'inline-flex h-9 w-9 items-center justify-center rounded-md border text-gray-600 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/30 focus-visible:ring-offset-1',
                              buildFocusMode === 'preview'
                                ? 'border-blue-200 bg-blue-50 text-blue-700'
                                : 'border-gray-200 bg-white hover:bg-gray-50 hover:text-gray-900',
                            )}
                            aria-label="Open draft preview"
                            title="Open draft preview"
                          >
                            <Monitor className="h-4 w-4" aria-hidden="true" />
                          </button>
                        </>
                      )}

                      {isDesktopViewport && (
                        <div ref={layoutMenuRootRef} className="relative">
                          <button
                            ref={layoutMenuTriggerRef}
                            type="button"
                            onClick={() => setLayoutMenuOpen((prev) => !prev)}
                            onKeyDown={(event) => {
                              if (event.key === 'Escape') {
                                if (isLayoutMenuOpen) {
                                  event.preventDefault();
                                  setLayoutMenuOpen(false);
                                }
                                return;
                              }
                              if (event.key === 'ArrowDown' || event.key === 'Enter' || event.key === ' ') {
                                event.preventDefault();
                                setLayoutMenuOpen(true);
                              }
                            }}
                            className="inline-flex items-center gap-2 rounded-md border border-gray-200 bg-white px-3 py-2 text-xs font-semibold text-gray-700 hover:bg-gray-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/30 focus-visible:ring-offset-1"
                            aria-haspopup="menu"
                            aria-expanded={isLayoutMenuOpen}
                            aria-controls={isLayoutMenuOpen ? layoutMenuId : undefined}
                            aria-label={`Layout options (current: ${buildFocusMode === 'split' ? 'Split' : buildFocusMode === 'flow' ? 'Flow' : buildFocusMode === 'preview' ? 'Draft preview' : 'Props'})`}
                            title={`Layout options (${buildFocusMode === 'split' ? 'Split' : buildFocusMode === 'flow' ? 'Flow' : buildFocusMode === 'preview' ? 'Draft preview' : 'Props'})`}
                          >
                            {showBuildDraftPreview ? <Monitor className="h-4 w-4" /> : <LayoutGrid className="h-4 w-4" />}
                            <span className="hidden xl:inline">{showBuildDraftPreview ? 'Draft preview' : 'Layout'}</span>
                            <ChevronDown className="h-4 w-4 text-gray-400" />
                          </button>

                          {isLayoutMenuOpen && (
                            <div
                              ref={layoutMenuRef}
                              id={layoutMenuId}
                              role="menu"
                              aria-orientation="vertical"
                              className="absolute right-0 top-full z-50 mt-2 w-64 rounded-lg border border-gray-200 bg-white p-1 shadow-xl"
                              onKeyDown={(event) => {
                                if (event.key === 'Escape') {
                                  event.preventDefault();
                                  setLayoutMenuOpen(false);
                                  layoutMenuTriggerRef.current?.focus?.();
                                  return;
                                }
                                if (event.key === 'ArrowDown') {
                                  event.preventDefault();
                                  focusLayoutMenuItem(1);
                                  return;
                                }
                                if (event.key === 'ArrowUp') {
                                  event.preventDefault();
                                  focusLayoutMenuItem(-1);
                                  return;
                                }
                              }}
                            >
                              <div className="px-2 py-1.5 text-[11px] font-semibold uppercase tracking-wide text-gray-400">
                                Focus mode
                              </div>
                              <button
                                type="button"
                                role="menuitemradio"
                                aria-checked={buildFocusMode === 'split'}
                                className="flex w-full items-center gap-2 rounded-md px-3 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50 focus-visible:bg-gray-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/20 focus-visible:ring-inset"
                                onClick={() => {
                                  setBuildFocusMode('split');
                                  setLayoutMenuOpen(false);
                                  layoutMenuTriggerRef.current?.focus?.();
                                }}
                              >
                                <span className="flex h-5 w-5 items-center justify-center">
                                  {buildFocusMode === 'split' ? <Check className="h-4 w-4 text-blue-600" /> : null}
                                </span>
                                Split (library + flow + props)
                              </button>
                              <button
                                type="button"
                                role="menuitemradio"
                                aria-checked={buildFocusMode === 'flow'}
                                className="flex w-full items-center gap-2 rounded-md px-3 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50 focus-visible:bg-gray-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/20 focus-visible:ring-inset"
                                onClick={() => {
                                  setBuildFocusMode('flow');
                                  setLayoutMenuOpen(false);
                                  layoutMenuTriggerRef.current?.focus?.();
                                }}
                              >
                                <span className="flex h-5 w-5 items-center justify-center">
                                  {buildFocusMode === 'flow' ? <Check className="h-4 w-4 text-blue-600" /> : null}
                                </span>
                                Flow only
                              </button>
                              <button
                                type="button"
                                role="menuitemradio"
                                aria-checked={buildFocusMode === 'props'}
                                className="flex w-full items-center gap-2 rounded-md px-3 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50 focus-visible:bg-gray-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/20 focus-visible:ring-inset"
                                onClick={() => {
                                  setBuildFocusMode('props');
                                  setLayoutMenuOpen(false);
                                  layoutMenuTriggerRef.current?.focus?.();
                                }}
                              >
                                <span className="flex h-5 w-5 items-center justify-center">
                                  {buildFocusMode === 'props' ? <Check className="h-4 w-4 text-blue-600" /> : null}
                                </span>
                                Properties only
                              </button>
                              <button
                                type="button"
                                role="menuitemradio"
                                aria-checked={buildFocusMode === 'preview'}
                                className="flex w-full items-center gap-2 rounded-md px-3 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50 focus-visible:bg-gray-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/20 focus-visible:ring-inset"
                                onClick={() => {
                                  setBuildFocusMode('preview');
                                  setLayoutMenuOpen(false);
                                  layoutMenuTriggerRef.current?.focus?.();
                                }}
                              >
                                <span className="flex h-5 w-5 items-center justify-center">
                                  {buildFocusMode === 'preview' ? <Check className="h-4 w-4 text-blue-600" /> : null}
                                </span>
                                <Monitor className="h-4 w-4 text-gray-400" />
                                Draft preview
                              </button>

                              <div className="my-1 h-px bg-gray-100" />
                              <div className="px-2 py-1.5 text-[11px] font-semibold uppercase tracking-wide text-gray-400">
                                Panels
                              </div>
                              <button
                                type="button"
                                role="menuitemcheckbox"
                                aria-checked={sidebarVisible}
                                disabled={buildFocusMode !== 'split'}
                                className={clsx(
                                  'flex w-full items-center gap-2 rounded-md px-3 py-2 text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/20 focus-visible:ring-inset',
                                  buildFocusMode !== 'split'
                                    ? 'cursor-not-allowed text-gray-300'
                                    : 'text-gray-700 hover:bg-gray-50 focus-visible:bg-gray-50',
                                )}
                                onClick={() => {
                                  setSidebarVisible((v) => !v);
                                }}
                              >
                                <PanelLeft className="h-4 w-4 text-gray-400" />
                                {sidebarVisible ? 'Hide library' : 'Show library'}
                              </button>
                              <button
                                type="button"
                                role="menuitemcheckbox"
                                aria-checked={buildFocusMode === 'split' && Boolean(selectedStep) && propsVisible}
                                disabled={buildFocusMode !== 'split' || !selectedStep}
                                className={clsx(
                                  'flex w-full items-center gap-2 rounded-md px-3 py-2 text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/20 focus-visible:ring-inset',
                                  buildFocusMode !== 'split' || !selectedStep
                                    ? 'cursor-not-allowed text-gray-300'
                                    : 'text-gray-700 hover:bg-gray-50 focus-visible:bg-gray-50',
                                )}
                                onClick={() => {
                                  setPropsVisible((v) => !v);
                                }}
                              >
                                <PanelRight className="h-4 w-4 text-gray-400" />
                                {buildFocusMode === 'split' && selectedStep && propsVisible ? 'Hide properties' : 'Show properties'}
                              </button>

                              <div className="my-1 h-px bg-gray-100" />
                              <button
                                type="button"
                                role="menuitem"
                                className="flex w-full items-center gap-2 rounded-md px-3 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50 focus-visible:bg-gray-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/20 focus-visible:ring-inset"
                                onClick={() => {
                                  resetBuildLayout();
                                  setLayoutMenuOpen(false);
                                  layoutMenuTriggerRef.current?.focus?.();
                                }}
                              >
                                <RotateCcw className="h-4 w-4 text-gray-400" />
                                Reset layout
                              </button>
                            </div>
                          )}
                        </div>
                      )}

                      {showBuildDraftPreview && isDesktopViewport && <button
                        ref={expandDraftTriggerRef}
                        type="button"
                        aria-label="Expand draft preview"
                        title="Expand draft preview"
                        onPointerDown={() => { draftEditorFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null; }}
                        onClick={() => setDraftPreviewExpanded(true)}
                        className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-md text-gray-500 hover:bg-gray-50 hover:text-gray-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/30"
                      ><Maximize2 className="h-4 w-4" aria-hidden="true" /></button>}
                      <button
                        type="button"
                        onClick={() => setUseInstanceLanes(!useInstanceLanes)}
                        className={clsx(
                          'flex items-center gap-2 px-3 py-2 rounded-lg shadow-sm border backdrop-blur-md transition-all text-sm font-medium h-fit focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/30 focus-visible:ring-offset-1',
                          useInstanceLanes
                            ? 'bg-blue-600 text-white border-blue-600 hover:bg-blue-700 shadow-blue-200'
                            : 'bg-white/90 text-slate-600 border-slate-200 hover:bg-slate-50 hover:text-slate-900',
                        )}
                        aria-label="Toggle instance lanes"
                        title="Toggle between standard roles and specific instance lanes"
                      >
                        <GripVertical className="w-4 h-4" />
                        <span className="hidden sm:inline">Instance Lanes</span>
                      </button>
                      {!isPresentationDemo && retainedCapture?.decodeRevision && <button ref={descriptionTrigger}
                        type="button" aria-label="Generate descriptions" title="Generate descriptions for observations in this draft"
                        onClick={() => openCaptureDescriptions(true)}
                        className="inline-flex h-9 shrink-0 items-center justify-center gap-2 rounded-md border border-slate-200 bg-white px-2 text-sm font-medium text-slate-700 shadow-sm hover:bg-slate-50 focus-visible:ring-2 focus-visible:ring-blue-500">
                        <FileText size={16} aria-hidden="true" /><span className="hidden lg:inline">Generate descriptions</span>
                      </button>}
                      {!isPresentationDemo && onSaveCase && onLoadCase && (
                        <CaseActionsMenu
                          ref={caseActionsRef}
                          onSave={onSaveCase}
                          onLoad={async (record, options) => {
                            const result = await onLoadCase(record, options);
                            if (result !== false) clearFlowHistory();
                            return result;
                          }}
                          onNewCase={onNewCase ? async () => {
                            const result = await onNewCase();
                            if (result !== false) clearFlowHistory();
                            return result;
                          } : undefined}
                          onImportCapture={onImportCapture ? async (draft, describe) => {
                            const result = await onImportCapture(draft);
                            if (result) {
                              clearFlowHistory();
                              if (describe && token && user?.id != null) setDescribeImported({ steps: draft.steps, token, ownerId: user.id });
                            }
                            return result;
                          } : undefined}
                          retainedCapture={retainedCapture}
                          onAddCaptureMessages={addCaptureMessages}
                          currentCaseName={caseName}
                          currentCaseVisibility={currentCaseVisibility}
                          currentCaseId={currentCaseId}
                          onOpenAdmin={() => onModeChange?.('admin')}
                        />
                      )}
                    </div>
                  </div>

                  <div data-build-scroll hidden={draftEditorVisible} className={draftEditorVisible ? 'hidden' : 'flex-1 overflow-y-auto custom-scrollbar bg-gray-50/30'}>
                    <div className={clsx('mx-auto', buildFocusMode === 'flow' ? 'max-w-5xl' : 'max-w-3xl')}>
                      {sequence.length === 0 && studioDraftState === 'restoring' ? (
                        <div className="py-24"><WorkspaceLoading label="Restoring your Studio draft…" /></div>
                      ) : sequence.length === 0 && studioDraftState === 'empty' && !isPresentationDemo && onSaveCase && onLoadCase && onImportCapture ? (
                        <div className="flex flex-col items-center px-6 pb-16 pt-24 text-center animate-modal-content">
                          <h3 className="text-lg font-semibold text-slate-900">Open a capture</h3>
                          <p className="mt-2 max-w-sm text-sm leading-6 text-slate-600">Choose a PCAP or PCAPNG file and select the messages to work with.</p>
                          <div className="mt-5 flex flex-wrap items-center justify-center gap-2">
                            <button type="button" disabled={!isAuthenticated} title={!isAuthenticated ? 'Sign in required' : undefined}
                              onClick={event => caseActionsRef.current?.openCaptureImport(event.currentTarget)}
                              className="inline-flex min-h-9 items-center justify-center gap-2 rounded-md bg-blue-600 px-3.5 py-2 text-sm font-medium text-white shadow-sm hover:bg-blue-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50">
                              <Upload className="h-4 w-4" aria-hidden="true" />Import PCAP
                            </button>
                            <button type="button" disabled={!isAuthenticated} title={!isAuthenticated ? 'Sign in required' : undefined}
                              onClick={event => caseActionsRef.current?.openMyCases(event.currentTarget)}
                              className="inline-flex min-h-9 items-center justify-center gap-2 rounded-md border border-slate-200 bg-white px-3.5 py-2 text-sm font-medium text-slate-700 shadow-sm hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50">
                              <FolderOpen className="h-4 w-4" aria-hidden="true" />Open existing Case
                            </button>
                          </div>
                        </div>
                      ) : sequence.length === 0 ? (
                        <div className="flex flex-col items-center justify-center py-32 px-6 text-center animate-modal-content">
                          <ClipboardList className="mx-auto mb-3 h-8 w-8 text-gray-400" aria-hidden="true" />
                          <h3 className="text-sm font-semibold text-gray-700 mb-1">Your flow is empty</h3>
                          <p className="text-xs text-gray-500 mb-5 max-w-xs">Add messages from the library, start with a reference Procedure, or ask AI for a draft. Added steps become editable here.</p>
                          <div className="flex flex-wrap items-center justify-center gap-2">
                            <button type="button" onClick={() => setLibraryDrawerOpen(true)} className="rounded-md border border-gray-200 bg-white px-3 py-1.5 text-xs font-medium text-gray-700 shadow-sm hover:bg-gray-50">Browse Library</button>
                            {onModeChange && <button type="button" onClick={() => onModeChange('procedure')} className="rounded-md border border-gray-200 bg-white px-3 py-1.5 text-xs font-medium text-gray-700 shadow-sm hover:bg-gray-50">Browse Procedures</button>}
                            {onModeChange && <button type="button" onClick={() => onModeChange('ai')} className="rounded-md bg-blue-600 px-3 py-1.5 text-xs font-medium text-white shadow-sm hover:bg-blue-700">Ask AI</button>}
                          </div>
                        </div>
                      ) : (
                      <SequenceFlow
                        steps={sequence}
                        selectedStepId={selectedStepId}
                        selectedProcedureInstanceId={selectedProcedureInstanceId}
                        onSelectStep={(id) => {
                          setSelectedStepId(id);
                          if (id) setSelectedProcedureInstanceId(null);
                        }}
                        onSelectProcedureInstanceId={(id) => {
                          setSelectedProcedureInstanceId(id);
                          if (id) setSelectedStepId(null);
                        }}
                        onReorder={handleReorder}
                        onMoveProcedureRun={handleMoveProcedureRun}
                        onDropNew={handleDropNew}
                        onDropProcedure={handleDropProcedure}
                        onDetachProcedure={handleDetachProcedure}
                        onSaveProcedureInstance={handleSaveWorkspaceProcedureToShelf}
                        onRenameProcedureInstance={handleRenameProcedureInstance}
                        onUngroupProcedureInstance={handleUngroupProcedureInstance}
                        onDelete={handleDeleteStep}
                        onDuplicate={handleDuplicateStep}
                        onAddOperation={handleAddFlowItem}
                        onOpenNotes={procedureInstanceId => openBuildNotes(procedureInstanceId ? { kind: 'procedure', id: procedureInstanceId } : { kind: 'case' })}
                        descriptionStepIds={descriptionStepIds}
                      />
                      )}
                    </div>
                  </div>
                </div>
              )}

              {viewMode === 'build' &&
                isDesktopViewport &&
                buildFocusMode === 'split' &&
                showBuildFlow &&
                propsVisible && (
                  <div
                    className="group relative w-3 cursor-col-resize z-20 select-none touch-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/30 focus-visible:ring-inset"
                    role="separator"
                    aria-label="Resize properties panel"
                    aria-orientation="vertical"
                    aria-valuenow={Math.round(propsWidth)}
                    aria-valuemin={320}
                    aria-valuemax={720}
                    tabIndex={0}
                    title="Drag or use arrow keys to resize"
                    onPointerDown={startResize('props')}
                    onKeyDown={handleResizeKeyDown('props')}
                  >
                    <div className="absolute inset-y-0 left-1/2 w-1 -translate-x-1/2 bg-slate-200 transition-all duration-150 group-hover:w-1.5 group-hover:bg-blue-400" />
                  </div>
                )}

              {showBuildProps && (
                <div
                  className={clsx(
                    'flex flex-col bg-white border-l border-gray-200 shadow-xl z-10 min-w-0',
                    buildFocusMode === 'props' || buildFocusMode === 'preview' ? 'flex-1 min-h-0 w-full overflow-hidden' : 'shrink-0',
                  )}
                  style={buildFocusMode === 'split' ? { width: propsWidth } : undefined}
                >
                  {buildFocusMode === 'preview' && !isFlowNote(selectedStep) && !flowNotesScope && <div className="shrink-0 border-b border-gray-100 px-4 py-2">
                    <button type="button" onClick={() => { setFlowNotesScope(null); setSelectedStepId(null); setSelectedProcedureInstanceId(null); }}
                      className="inline-flex items-center gap-1.5 rounded text-xs font-medium text-gray-600 hover:text-gray-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/30">
                      <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />Back to flow
                    </button>
                  </div>}
                  {buildFocusMode === 'props' && (
                    <div className="flex items-center justify-between border-b border-gray-100 px-4 py-3">
                      <div className="text-sm font-semibold text-gray-900">Properties</div>
                      <button
                        type="button"
                        onClick={() => setBuildFocusMode('split')}
                        className="rounded-md border border-gray-200 bg-white px-3 py-1.5 text-xs font-semibold text-gray-700 hover:bg-gray-50"
                      >
                        Back to split
                      </button>
                    </div>
                  )}
                    <Suspense fallback={<WorkspaceLoading label="Loading properties…" />}>
                      <PropertyPanel
                        selectedStep={selectedStep}
                        onBackToFlow={buildFocusMode === 'preview' ? () => { setFlowNotesScope(null); setSelectedStepId(null); setSelectedProcedureInstanceId(null); } : undefined}
                        steps={sequence}
                        useInstanceLanes={useInstanceLanes}
                        onClose={() => {
                          if (flowNotesScope) closeBuildNotes();
                          else { setSelectedStepId(null); setSelectedProcedureInstanceId(null); }
                        }}
                        onUpdateStep={handleUpdateStep}
                        onSelectStep={id => { setSelectedStepId(id); setSelectedProcedureInstanceId(null); }}
                        onDeleteStep={handleDeleteStep}
                        onDuplicateStep={handleDuplicateStep}
                        onMoveNote={(id, direction) => editSequence(current => moveFlowNote(current, id, direction))}
                        onAddScopedNote={(stepId, placement) => handleAddFlowItem('description', undefined, { stepId, placement })}
                        onLoadMessageDetail={ensureMessageDetailLoaded}
                        onRefreshFromTruth={handleRefreshStepFromTruth}
                        canRefreshFromTruth={canRefreshSelectedFromTruth}
                        notesOpen={Boolean(flowNotesScope)}
                        onActiveNoteChange={setActiveBuildNoteId}
                        descriptionPreviewStatus={showBuildDraftPreview && descriptionPreviewFeedback?.steps === sequence && descriptionPreviewFeedback.noteId === selectedStep?.id ? descriptionPreviewFeedback.status : undefined}
                        notesOwnerId={flowNotesScope?.kind === 'procedure' ? flowNotesScope.id : flowNotesScope?.kind === 'case' ? null : undefined}
                        notesOwnerTitle={flowNotesScope?.kind === 'procedure' ? sequence.find(step => step.procedureInstanceId === flowNotesScope.id)?.procedureTitle || 'Procedure notes' : 'Case notes'}
                        onCloseNotes={closeBuildNotes}
                        onOpenNoteTarget={openBuildNoteTarget}
                        onAddNote={() => { const scope = flowNotesScope; closeBuildNotes(); handleAddFlowItem('description', scope?.kind === 'procedure' ? scope.id : null); }}
                      />
                    </Suspense>
                </div>
              )}

              {mobileLibraryOpen && (
                <div
                  className="fixed inset-0 z-50 bg-black/40 animate-modal-backdrop"
                  onPointerDown={(event) => {
                    if (event.target === event.currentTarget) setLibraryDrawerOpen(false);
                  }}
                >
                  <div
                    ref={libraryDrawerRef}
                    role="dialog"
                    aria-modal="true"
                    aria-labelledby="build-library-title"
                    tabIndex={-1}
                    className="flex h-full w-80 max-w-[90vw] flex-col bg-white shadow-2xl"
                    onPointerDown={(event) => event.stopPropagation()}
                  >
                    <div className="flex items-center justify-between border-b border-gray-100 px-4 py-3">
                      <h2 id="build-library-title" className="text-sm font-semibold text-gray-900">
                        Message Library
                      </h2>
                      <button
                        type="button"
                        onClick={() => setLibraryDrawerOpen(false)}
                        className="rounded-full border border-gray-200 p-1 text-gray-500 hover:text-gray-900"
                        aria-label="Close"
                      >
                        <X className="h-4 w-4" />
                      </button>
                    </div>
                    <div className="flex-1 min-h-0 overflow-hidden">
                      <Sidebar
                        className="w-full h-full border-r-0"
                        library={library}
                        onAddStep={handleAddStep}
                        procedures={shelfItems}
                        procedureLibraryOwned={procedureLibraryOwned}
                        procedureLibraryPublic={procedureLibraryPublic}
                        onInsertProcedure={handleInsertShelfProcedure}
                        onInsertLibraryProcedure={handleInsertLibraryProcedure}
                        onAIReviewLibraryProcedure={handleAIReviewLibraryProcedure}
                        aiReviewLoadingCaseId={aiReviewLoadingCaseId}
                        onSubmitLibraryProcedureForReview={handleSubmitLibraryProcedureForReview}
                        submitReviewLoadingCaseId={submitReviewLoadingCaseId}
                        onDeleteProcedure={removeShelfItem}
                        onRenameProcedure={handleRenameShelfProcedure}
                        onSaveCurrentCaseToShelf={handleSaveCurrentCaseToShelf}
                        onRefreshProcedureLibrary={refreshProcedureLibrary}
                        procedureLibraryLoading={procedureLibraryLoading}
                        procedureLibraryError={procedureLibraryError}
                        onBrowsePublicProcedures={() => setPublicProceduresModalOpen(true)}
                        onViewSpecProcedure={() => onModeChange?.('procedure')}
                      />
                    </div>
                  </div>
                </div>
              )}

              {mobilePropsOpen && (
                <div
                  className="fixed inset-0 z-50 flex justify-end bg-black/40 px-2 py-4 animate-modal-backdrop"
                  onPointerDown={(event) => {
                    if (event.target === event.currentTarget) closeBuildPropsDrawer();
                  }}
                >
                  <div
                    ref={propsDrawerRef}
                    role="dialog"
                    aria-modal="true"
                    aria-labelledby={flowNotesScope ? undefined : 'build-props-title'}
                    aria-label={flowNotesScope ? 'Flow notes' : undefined}
                    tabIndex={-1}
                    className="pointer-events-auto flex h-full w-full max-w-md flex-col bg-white shadow-2xl"
                    onPointerDown={(event) => event.stopPropagation()}
                  >
                    <div className="flex items-center justify-between border-b border-gray-100 px-4 py-3">
                      <h2 id="build-props-title" className="text-sm font-semibold text-gray-900">
                        {flowNotesScope ? 'Flow notes' : isFlowNote(selectedStep) ? 'Description' : 'Properties'}
                      </h2>
                      <button type="button" onClick={openDraftPreview} className="ml-auto mr-3 inline-flex items-center gap-1.5 rounded text-xs font-medium text-gray-600 hover:text-gray-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/30"><Monitor className="h-3.5 w-3.5" aria-hidden="true" />Draft preview</button>
                      <button
                        type="button"
                        onClick={closeBuildPropsDrawer}
                        className="rounded-full border border-gray-200 p-1 text-gray-500 hover:text-gray-900"
                        aria-label="Close"
                      >
                        <X className="h-4 w-4" />
                      </button>
                    </div>
                    <div className="flex-1 min-h-0">
                      <Suspense fallback={<WorkspaceLoading label="Loading properties…" />}>
                      <PropertyPanel
                        selectedStep={selectedStep}
                        embedded={isFlowNote(selectedStep)}
                        descriptionPreviewStatus={showBuildDraftPreview && descriptionPreviewFeedback?.steps === sequence && descriptionPreviewFeedback.noteId === selectedStep?.id ? descriptionPreviewFeedback.status : undefined}
                        steps={sequence}
                        useInstanceLanes={useInstanceLanes}
                        onClose={() => {
                          setSelectedStepId(null);
                          setSelectedProcedureInstanceId(null);
                        }}
                        onUpdateStep={handleUpdateStep}
                        onSelectStep={id => { setSelectedStepId(id); setSelectedProcedureInstanceId(null); }}
                        onDeleteStep={handleDeleteStep}
                        onDuplicateStep={handleDuplicateStep}
                        onMoveNote={(id, direction) => editSequence(current => moveFlowNote(current, id, direction))}
                        onAddScopedNote={(stepId, placement) => handleAddFlowItem('description', undefined, { stepId, placement })}
                        onRefreshFromTruth={handleRefreshStepFromTruth}
                        canRefreshFromTruth={canRefreshSelectedFromTruth}
                        notesOpen={Boolean(flowNotesScope)}
                        onActiveNoteChange={setActiveBuildNoteId}
                        notesOwnerId={flowNotesScope?.kind === 'procedure' ? flowNotesScope.id : flowNotesScope?.kind === 'case' ? null : undefined}
                        notesOwnerTitle={flowNotesScope?.kind === 'procedure' ? sequence.find(step => step.procedureInstanceId === flowNotesScope.id)?.procedureTitle || 'Procedure notes' : 'Case notes'}
                        onCloseNotes={closeBuildNotes}
                        onOpenNoteTarget={openBuildNoteTarget}
                        onAddNote={() => { const scope = flowNotesScope; closeBuildNotes(); handleAddFlowItem('description', scope?.kind === 'procedure' ? scope.id : null); setPropsDrawerOpen(true); }}
                      />
                      </Suspense>
                    </div>
                  </div>
                </div>
              )}
            </>
          </RetainedMode>
          {showBuildDraftPreview && isDesktopViewport && !expandedDraftPreview && <div
            className="group relative w-3 shrink-0 cursor-col-resize z-20 select-none touch-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/30 focus-visible:ring-inset"
            role="separator" aria-label="Resize Build panel" aria-orientation="vertical"
            aria-valuenow={Math.round(draftEditorWidth)} aria-valuemin={320} aria-valuemax={draftEditorMaxWidth}
            tabIndex={0} title="Drag or use arrow keys to resize"
            onPointerDown={startResize('draft-editor')} onKeyDown={handleResizeKeyDown('draft-editor')}
          ><div className="absolute inset-y-0 left-1/2 w-1 -translate-x-1/2 bg-slate-200 transition-all duration-150 group-hover:w-1.5 group-hover:bg-blue-400" /></div>}
          <RetainedMode name="draft-preview" active={showBuildDraftPreview}>
            <div
              data-build-draft-preview="true"
              aria-label="Draft preview"
              className={clsx(
                'flex min-w-0 flex-1 flex-col bg-slate-50/50',
                isDesktopViewport && !expandedDraftPreview ? 'border-l border-gray-200' : '',
              )}
            >
              {expandedDraftPreview && <div className="flex shrink-0 items-center border-b border-gray-200 bg-white px-4 py-2">
                <button ref={returnToEditingRef} type="button" onClick={returnToDraftEditing}
                  className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium text-gray-600 hover:bg-gray-50 hover:text-gray-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/30">
                  <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />Back to editing
                </button>
              </div>}
              {isMobileViewport && (
                <div className="flex shrink-0 items-center justify-between border-b border-gray-200 bg-white px-4 py-2.5">
                  <div className="flex min-w-0 items-center gap-2">
                    <Monitor className="h-4 w-4 shrink-0 text-gray-500" aria-hidden="true" />
                    <span className="truncate text-sm font-semibold text-gray-900">Draft preview</span>
                  </div>
                  <button
                    type="button"
                    onClick={returnFromDraftPreview}
                    className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-gray-200 bg-white px-2.5 py-1.5 text-xs font-semibold text-gray-700 hover:bg-gray-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/30"
                  >
                    <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
                    Back to Build
                  </button>
                </div>
              )}
              <div ref={draftWalkthroughHost} className="shrink-0">
                <WalkthroughPlayer guides={walkthroughs?.filter(guide => guide.steps.length > 0) ?? []}
                  guide={draftGuide} page={draftGuidePage} onStart={startDraftWalkthrough}
                  onStep={stepId => {
                    if (!draftGuide) return;
                    setDraftWalkthroughInspection(undefined);
                    setDraftWalkthrough({ id: draftGuide.id, stepId });
                  }}
                  onReturn={draftWalkthroughInspection && draftGuidePage?.focus ? () => setDraftWalkthroughInspection(undefined) : undefined}
                  onClose={closeDraftWalkthrough} onInspect={inspectDraftWalkthrough} />
              </div>
              <Suspense fallback={<WorkspaceLoading label="Loading draft preview…" />}>
                <LazyPreviewMode
                  steps={sequence}
                  useInstanceLanes={useInstanceLanes}
                  compactRecordedDetails={observationMode || Boolean(draftGuidePage)}
                  startWithDetailsCollapsed
                  draftPreview={!draftGuidePage}
                  readingViewRef={draftWalkthroughView}
                  restoreReadingView={draftWalkthroughRestore}
                  readingEntry={draftGuidePage ? draftWalkthroughInspection ?? draftFocusEntry : undefined}
                  activeDescriptionId={activeDescriptionId}
                  controlledSelectedStepId={draftGuidePage ? undefined : selectedStep && !isFlowNote(selectedStep) ? selectedStep.id : null}
                  onSelectSourceStep={draftGuidePage ? undefined : selectSourceStepFromPreview}
                  notesOwnerId={draftNoteOwnerId}
                  notesOwnerTitle={draftNoteOwnerTitle}
                  onSelectDescription={selectDescriptionFromPreview}
                  onDescriptionPreviewFeedback={setDescriptionPreviewFeedback}
                />
              </Suspense>
            </div>
          </RetainedMode>
          <RetainedMode name="preview" active={viewMode === 'preview'}>
            {previewContent ?? (
            <Suspense fallback={<WorkspaceLoading label="Loading preview…" />}>
              <LazyPreviewMode
                key={`reading:${conversationId}:${currentCaseId ?? 'draft'}`}
                steps={sequence}
                useInstanceLanes={useInstanceLanes}
                compactRecordedDetails={observationMode}
                notesOpen={previewNotesOpen}
                onNotesOpenChange={setPreviewNotesOpen}
                notesOwnerTitle={caseName ? `${caseName} notes` : 'Case notes'}
                notesTriggerRef={previewNotesTriggerRef}
                readingEntry={readingEntry?.context === readingContext ? readingEntry : undefined}
              />
            </Suspense>
            )}
          </RetainedMode>
          <RetainedMode name="truth" active={viewMode === 'truth'}>
            <Suspense fallback={<WorkspaceLoading label="Loading library…" />}>
              <LazyTruthMode
                caseSteps={sequence}
                caseName={caseName}
                library={library}
                libraryLoading={libraryLoading}
                libraryError={libraryError}
                onReloadLibrary={handleReloadLibrary}
              />
            </Suspense>
          </RetainedMode>
        </div>
      </div>
      <PublicProceduresModal
        isOpen={publicProceduresModalOpen}
        onClose={() => setPublicProceduresModalOpen(false)}
        onInsert={handleInsertFromPublicProcedures}
      />
      {snapshotNameDialogOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 px-4 animate-modal-backdrop"
          onPointerDown={(event) => {
            if (event.target === event.currentTarget) cancelSnapshotName();
          }}
        >
          <div
            ref={snapshotNameDialogRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby="snapshot-name-title"
            aria-describedby="snapshot-name-description"
            tabIndex={-1}
            className="w-full max-w-md rounded-2xl bg-white p-5 shadow-2xl animate-modal-content"
            onPointerDown={(event) => event.stopPropagation()}
          >
            <h2 id="snapshot-name-title" className="text-sm font-semibold text-gray-900">
              Save snapshot
            </h2>
            <p id="snapshot-name-description" className="mt-1 text-sm text-gray-600">
              Choose a name for the pre-replace workspace.
            </p>
            <form
              className="mt-4"
              onSubmit={(event) => {
                event.preventDefault();
                confirmSnapshotName();
              }}
            >
              <label className="block text-sm font-medium text-gray-700">
                Snapshot name
                <input
                  type="text"
                  value={snapshotNameDraft}
                  onChange={(e) => setSnapshotNameDraft(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-gray-200 px-3 py-2 text-sm focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
                  maxLength={90}
                  autoFocus
                />
              </label>
              <div className="mt-1 flex items-center justify-between text-[11px] text-gray-400">
                <span>
                  {snapshotNameError ? <span className="text-red-600">{snapshotNameError}</span> : <span>&nbsp;</span>}
                </span>
                <span>{snapshotNameDraft.length}/90</span>
              </div>
              <div className="mt-4 flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={cancelSnapshotName}
                  className="rounded-md border border-gray-200 px-3 py-1.5 text-sm font-medium text-gray-700 hover:bg-gray-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/40"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="rounded-md bg-blue-600 px-3 py-1.5 text-sm font-semibold text-white hover:bg-blue-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/40"
                >
                  Save
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
    </>
  );
}

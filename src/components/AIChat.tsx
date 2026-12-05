import { buildFlowTimeline, summarizeStepForContext, previewStepIndex } from '../utils/stepContext';
import { chatOwnerScope, createChatSessionStore, type StoredChatSession } from './ai-chat/chatSessionStore';
import { scrollBehaviorForMotion } from '../utils/motion';
import { consumeSSEBuffer, type SSEEvent } from '../utils/sse';
import {
  ChangeEvent,
  ClipboardEvent,
  DragEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { Activity, AlertCircle, ArrowDown, ArrowRightCircle, Check, Eye, Loader2, LockKeyhole, Menu, MessageCircleQuestion, MessageSquareText, Paperclip, Settings as SettingsIcon, Sparkles, Trash2, User } from 'lucide-react';
import ReactMarkdown from 'react-markdown';
import clsx from 'clsx';
import thinkingTickerUrl from '../data/thinkingTicker.json?url';
import { REMARK_PLUGINS, linkifySpec } from '../utils/markdown';
import { linkifyFlowReferences } from '../utils/flowLinkify';
import { useFocusTrap } from '../hooks/useFocusTrap';
import { useBodyScrollLock } from '../hooks/useBodyScrollLock';
import { useConfirm } from '../contexts/useConfirm';
import { findClarificationQuestion, createWelcomeMessage, isMessageInCaseScope, isSelectionInSequence, stampConversationId, stampMessagesWithConversation } from './ai-chat/chatSession';
import { applyContextBudget } from '../utils/aiContextBudget';
import { buildSelectedTruthContext } from '../utils/selectedTruthContext';
import { buildAgentExplanation } from '../utils/aiExplanationContext';
import { classifyExpectedChange, type ExpectedChangeHint } from './ai-chat/expectedChange';
import {
  FALLBACK_QUIRKY_TICKERS,
  FALLBACK_TELECOM_TICKERS,
  normalizeTickerSource,
  shuffleTickerEntries,
} from './ai-chat/thinkingTicker';
import { aiChatUrlTransform, buildAIChatMarkdownComponents } from './ai-chat/markdownComponents';
import AIChatSettingsModal from './ai-chat/AIChatSettingsModal';
import {
  DEFAULT_SETTINGS,
  clearSavedSettings,
  clearStreamPreference,
  loadSavedSettings,
  loadStreamPreference,
  mapServerConfig,
  persistSettings,
  persistStreamPreference,
  normalizeUrl,
} from './ai-chat/aiSettings';
import type { ApiSettings } from './ai-chat/aiSettings';
import type { UpstreamProbeResult } from './ai-chat/upstreamProbeTypes';
import ChatComposer from './ai-chat/ChatComposer';
import AnswerActions from './ai-chat/AnswerActions';
import './ai-chat/aiWorkspace.css';
import SelectionAttachment from './ai-chat/SelectionAttachment';
import SimilarCaptureCases from './ai-chat/SimilarCaptureCases';
import type { MessageStep, TestStep, IENode } from '../types/ie';
import type { AgentActivity, AttachmentKind, ChatAttachment, ChatMessage, OptimizationResult, TaskHint } from '../types/chat';
import type {
  ApplySequenceOptions,
  SupportIdxEntry,
  AssistantIntent,
  AssistantIntentMeta,
  CoreIntent,
  GeneratedStep,
  OptimizationSuggestion,
  ClarificationOption,
  DiagnosticItem,
  FollowupAction,
  AIPreviewEntry,
  PreviewSelection,
  PreviewAttachmentSummary,
  AIPreviewSource,
  PreviewIntent,
  PreviewFeatureTag,
  AIExplanation,
  IEValueOverride,
  IESuggestion,
  ClarifyingQuestion,
  ClarifyingQuestionPayload,
  ConversationSummary,
  ChangeKind,
} from '../types/ai';
import type { ReliablePersistQueueHandle } from '../hooks/useReliablePersistQueue';
import { defaultQueueSnapshot } from '../hooks/useReliablePersistQueue';
import { useAuth } from '../contexts/useAuth';
import AIExplanationCard from './AIExplanationCard';

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;
const EMPTY_AI_EXPLANATIONS: AIExplanation[] = [];

interface PendingAttachment {
  id: string;
  file: File;
  kind: AttachmentKind;
}

type PreviewPaneMode = 'workspace' | 'ai';

interface SerializedAttachment {
  id: string;
  name: string;
  kind: AttachmentKind;
  contentType: string;
  size: number;
  data: string;
}

type TickerBuckets = {
  telecom: string[];
  quirky: string[];
};

interface AIChatProps {
  onApplySequence?: (steps: GeneratedStep[], options?: ApplySequenceOptions) => void;
  onApplyOptimization?: (suggestions: OptimizationSuggestion[]) => void;
  activeSequence: TestStep[];
  caseId?: number | null;
  caseRevision?: number;
  captureSelection?: MessageStep | null;
  caseName: string;
  caseDescription: string;
  conversationId: string;
  activeConversation?: ConversationSummary | null;
  onPreviewFlow?: (entry: AIPreviewEntry) => void;
  previewMode: PreviewPaneMode;
  currentPreviewEntry: AIPreviewEntry | null;
  onClearPreview?: () => void;
  focusedMessageId?: string | null;
  onFocusMessage?: (messageId: string | null) => void;
  pendingSelection?: PreviewSelection;
  onClearPendingSelection?: () => void;
  focusChatMessageId?: string | null;
  onClearFocusChatMessage?: () => void;
  onExplanationsUpdate?: (items: AIExplanation[]) => void;
  promptSuggestion?: PromptSuggestion | null;
  onPromptSuggestionConsumed?: (id: string) => void;
  currentSelection?: PreviewSelection | null;
  selectionMessageStep?: MessageStep | null;
  onShowConversationDrawer?: () => void;
  onOpenPreview?: () => void;
  readOnly?: boolean;
  qaOnly?: boolean;
  persistQueueHandle: ReliablePersistQueueHandle;
  onQueueSyncedChange?: (handler: ((messageId: string) => void) | null) => void;
}

const MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024;
const MAX_ATTACHMENTS = 2;
const ATTACHMENT_ACCEPT = '.png,.jpg,.jpeg,.bmp';
const REMOTE_PERSIST_MAX_ATTEMPTS = 60;
const REMOTE_PERSIST_RETRY_DELAY_MS = 250;
const THINKING_TICKER_INTERVAL_MS = 3600;
const AGENT_TOOL_LABELS: Record<string, string> = {
  list_workspace_files: 'Workspace files',
  search_workspace_files: 'Workspace search',
  read_workspace_file: 'Workspace file',
  get_flow_overview: 'Flow overview',
  search_messages: 'Message search',
  get_message: 'Message / IE',
  get_truth: 'Linked Truth',
  search_fields: 'Capture field search',
  search_spec_sources: 'Specification search',
  read_spec_source: 'Specification source',
  inspect_pcap_frames: 'PCAP frame inspection',
  shell_tool: 'Case workspace analysis',
  codex_turn: 'Codex',
};

interface PromptSuggestion {
  id: string;
  text: string;
}

type EntryPoint = 'chat' | 'preview_selection' | 'ie_drawer' | 'workspace_toolbar';

type EditTarget = 'workspace' | 'ai_preview' | 'none';

type PreviewActionHint = 'auto' | 'append' | 'replace' | 'branch' | 'keep' | 'clear';

const mapExpectedChangeToChangeKind = (hint?: ExpectedChangeHint): ChangeKind => {
  switch (hint) {
    case 'expand':
      return 'expand';
    case 'shrink_or_refactor':
      return 'shrink';
    default:
      return 'auto';
  }
};

interface AssistantRequestControl {
  entry_point: EntryPoint;
  task_hint: TaskHint;
  allowed_intents: CoreIntent[];
  focus_step_ids?: string[];
  focus_message_ids?: string[];
  focus_ie_ids?: string[];
  focus_preview_id?: string | null;
  edit_target?: EditTarget;
  preview_action_hint?: PreviewActionHint;
  prior_step_count?: number;
  user_change_hint?: ChangeKind;
  expected_change?: ExpectedChangeHint;
}

interface FocusExtractionResult {
  summaryText?: string;
  ieDetailsText?: string;
  focusStepIds: string[];
  focusMessageIds: string[];
  focusIeIds: string[];
}

const TASK_HINT_OPTIONS: { id: TaskHint; label: string; description: string }[] = [
  { id: 'auto', label: 'Auto', description: 'Let the AI decide which task is most helpful.' },
  { id: 'generation', label: 'Generate cases', description: 'Prioritize building or updating the signaling steps.' },
  { id: 'troubleshooting', label: 'Troubleshoot', description: 'Focus on diagnosing defects and inconsistencies.' },
  { id: 'clarification', label: 'Clarify needs', description: 'Gather missing context before editing the test flow.' },
];

const describeTaskHint = (hint: TaskHint): string | null => {
  switch (hint) {
    case 'generation':
      return 'The user would like you to focus on generating or updating the signaling test case steps.';
    case 'troubleshooting':
      return 'The user would like extra attention on diagnosing issues in the current flow.';
    case 'clarification':
      return 'Start by asking for the missing information before changing the test flow.';
    default:
      return null;
  }
};

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const buildClarificationQuestionId = (question: string): string =>
  question.trim().replace(/\s+/g, ' ').toLowerCase();
const buildClarificationBlock = (question: string, id?: string): string => {
  const normalized = question.trim().replace(/\s+/g, ' ');
  const tag = (id ?? buildClarificationQuestionId(question)).slice(0, 80);
  return `<!--QID:${tag}-->\nQ: ${normalized}\nA: `;
};
const buildClarificationBlockRegex = (id: string): RegExp => {
  const escaped = escapeRegExp(id);
  const currentPattern = `<!--QID:${escaped}-->\\s*\\nQ:\\s*[\\s\\S]*?\\nA:\\s*`;
  return new RegExp(`${currentPattern}[\\s\\S]*?(?=(<!--QID:)|$)`, 'i');
};
const buildLegacyClarificationRegex = (question: string): RegExp => {
  const normalized = question.trim().replace(/\s+/g, ' ');
  const pattern = `(^|\\n)Q:\\s*${escapeRegExp(normalized)}\\s*\\nA:\\s*`;
  return new RegExp(`${pattern}[\\s\\S]*?(?=(\\nQ:\\s)|$)`, 'i');
};
const clarBlockExists = (text: string, blockId: string, question: string): boolean =>
  buildClarificationBlockRegex(blockId).test(text) || buildLegacyClarificationRegex(question).test(text);
const replaceClarificationBlockText = (
  value: string,
  question: string,
  block: string,
  id: string,
): { next: string; replaced: boolean } => {
  const regex = buildClarificationBlockRegex(id);
  const normalized = block.endsWith('\n') ? block : `${block}\n`;
  let replaced = false;
  const next = value.replace(regex, (_segment, leadingNewline: string | undefined) => {
    replaced = true;
    const prefix = leadingNewline || '';
    return `${prefix}${normalized}`;
  });
  if (!replaced) {
    const fallbackRegex = buildLegacyClarificationRegex(question);
    const fallbackNext = next.replace(fallbackRegex, (_segment, leadingNewline: string | undefined) => {
      replaced = true;
      const prefix = leadingNewline || '';
      return `${prefix}${normalized}`;
    });
    return { next: fallbackNext, replaced };
  }
  return { next, replaced };
};
const injectClarificationSnippetValue = (value: string, snippet: string, replaceExisting: boolean): string => {
  const normalized = snippet.endsWith('\n') ? snippet : `${snippet}\n`;
  if (replaceExisting || !value.trim()) {
    return normalized;
  }
  const trimmed = value.trimEnd();
  const spacer = trimmed ? '\n\n' : '';
  return `${trimmed}${spacer}${normalized}`;
};

const normalizeClarifyingQuestionText = (text: string): string => text.trim().replace(/\s+/g, ' ');
const isClarifyingQuestionEntry = (value: unknown): value is ClarifyingQuestion =>
  Boolean(
    value &&
    typeof value === 'object' &&
    typeof (value as ClarifyingQuestion).id === 'string' &&
    typeof (value as ClarifyingQuestion).text === 'string',
  );

const ensureUniqueClarificationId = (candidate: string, used: Set<string>): string => {
  const base = (candidate || `clarification-${used.size + 1}`).trim() || `clarification-${used.size + 1}`;
  let trimmed = base.slice(0, 80);
  let suffix = 2;
  while (used.has(trimmed)) {
    const nextCandidate = `${base}-${suffix}`;
    trimmed = nextCandidate.slice(0, 80);
    suffix += 1;
  }
  used.add(trimmed);
  return trimmed;
};

const buildClarificationIdCandidate = (sourceId: string | undefined, normalizedText: string, index: number): string => {
  if (sourceId && sourceId.trim()) return sourceId.trim();
  const base = buildClarificationQuestionId(normalizedText) || 'clarification';
  return `${base}-${index + 1}`;
};

const toClarifyingQuestionEntry = (
  value: ClarifyingQuestion | ClarifyingQuestionPayload,
  index: number,
  used: Set<string>,
): ClarifyingQuestion | null => {
  if (isClarifyingQuestionEntry(value)) {
    const normalizedText = normalizeClarifyingQuestionText(value.text);
    if (!normalizedText) return null;
    const candidate = buildClarificationIdCandidate(value.id, normalizedText, index);
    const id = ensureUniqueClarificationId(candidate, used);
    return { id, text: normalizedText, raw: value.raw ?? value };
  }
  if (typeof value === 'string') {
    const normalizedText = normalizeClarifyingQuestionText(value);
    if (!normalizedText) return null;
    const candidate = buildClarificationIdCandidate(undefined, normalizedText, index);
    const id = ensureUniqueClarificationId(candidate, used);
    return { id, text: normalizedText, raw: value };
  }
  if (value && typeof value === 'object') {
    const payload = value as Record<string, unknown>;
    const possibleText =
      (typeof payload.text === 'string' && payload.text) ||
      (typeof payload.question === 'string' && payload.question) ||
      (typeof payload.label === 'string' && payload.label) ||
      '';
    const normalizedText = normalizeClarifyingQuestionText(possibleText);
    if (!normalizedText) return null;
    const candidateId =
      (typeof payload.id === 'string' && payload.id) ||
      (typeof payload.uid === 'string' && payload.uid) ||
      undefined;
    const candidate = buildClarificationIdCandidate(candidateId, normalizedText, index);
    const id = ensureUniqueClarificationId(candidate, used);
    return { id, text: normalizedText, raw: value as ClarifyingQuestionPayload };
  }
  return null;
};

const normalizeClarifyingQuestionList = (value: unknown): ClarifyingQuestion[] => {
  if (!Array.isArray(value)) return [];
  const used = new Set<string>();
  const normalized: ClarifyingQuestion[] = [];
  value.forEach((item, index) => {
    const entry = toClarifyingQuestionEntry(item as ClarifyingQuestion | ClarifyingQuestionPayload, index, used);
    if (entry) {
      normalized.push(entry);
    }
  });
  return normalized;
};

const normalizeMessageClarifyingQuestions = (message: ChatMessage): ChatMessage => {
  if (!message?.data) return message;
  const legacyCandidate = (message.data as Record<string, unknown>).clarifying_questions;
  const legacySource =
    typeof message.data.clarifyingQuestions === 'undefined' && Array.isArray(legacyCandidate)
      ? legacyCandidate
      : undefined;
  const source = message.data.clarifyingQuestions ?? legacySource;
  const normalized = normalizeClarifyingQuestionList(source);
  const hasExisting =
    Array.isArray(message.data.clarifyingQuestions) && message.data.clarifyingQuestions.every(isClarifyingQuestionEntry);
  if (!normalized.length && !legacySource) {
    if (!hasExisting || !message.data.clarifyingQuestions?.length) {
      return message;
    }
  }
  if (hasExisting && normalized.length === message.data.clarifyingQuestions!.length) {
    const identical = normalized.every(
      (entry, idx) =>
        message.data!.clarifyingQuestions![idx].id === entry.id &&
        message.data!.clarifyingQuestions![idx].text === entry.text,
    );
    if (identical) {
      return message;
    }
  }
  const nextData = { ...message.data, clarifyingQuestions: normalized.length ? normalized : undefined };
  return { ...message, data: nextData };
};

const normalizeMessagesClarifyingQuestions = (messages: ChatMessage[]): ChatMessage[] =>
  messages.map((msg) => normalizeMessageClarifyingQuestions(msg));

const renderIntentLabel = (intent?: AssistantIntent | null): string | null => {
  switch (intent) {
    case 'case_generation':
      return 'Generate case';
    case 'troubleshooting':
      return 'Troubleshoot';
    case 'clarification_needed':
      return 'Clarify';
    case 'general':
      return 'General';
    case 'mixed':
      return 'Mixed';
    default:
      return null;
  }
};

const CORE_INTENT_PALETTE: Record<CoreIntent, { label: string; className: string }> = {
  explain_flow: { label: 'Explain flow', className: 'bg-indigo-100 text-indigo-800 border-indigo-200' },
  generate_case: { label: 'Generate flow', className: 'bg-sky-100 text-sky-800 border-sky-200' },
  edit_case: { label: 'Edit flow', className: 'bg-blue-100 text-blue-800 border-blue-200' },
  optimize_ie: { label: 'Optimize IE', className: 'bg-rose-50 text-rose-700 border-rose-200' },
  troubleshoot: { label: 'Troubleshoot', className: 'bg-amber-100 text-amber-800 border-amber-200' },
  clarify: { label: 'Clarify', className: 'bg-emerald-100 text-emerald-800 border-emerald-200' },
  summarize: { label: 'Summarize', className: 'bg-purple-100 text-purple-800 border-purple-200' },
};

const isCoreIntent = (value: unknown): value is CoreIntent => typeof value === 'string' && value in CORE_INTENT_PALETTE;

const renderCoreIntentPalette = (intent: CoreIntent) => CORE_INTENT_PALETTE[intent] || null;

const normalizeAssistantIntentValue = (value?: string | null): AssistantIntent | null => {
  if (!value) return null;
  const lowered = value.toLowerCase();
  if (lowered === 'case_generation' || lowered === 'generation') return 'case_generation';
  if (lowered === 'troubleshooting') return 'troubleshooting';
  if (lowered === 'clarification_needed' || lowered === 'clarification') return 'clarification_needed';
  if (lowered === 'general') return 'general';
  if (lowered === 'mixed') return 'mixed';
  return null;
};

const inferAssistantIntent = (
  rawIntent?: string | null,
  hasSteps?: boolean,
  hasDiagnostics?: boolean,
  hasClarifications?: boolean,
): AssistantIntent | null => {
  const normalized = normalizeAssistantIntentValue(rawIntent);
  if (normalized) return normalized;
  if (hasSteps && hasDiagnostics) return 'mixed';
  if (hasSteps) return 'case_generation';
  if (hasDiagnostics) return 'troubleshooting';
  if (hasClarifications) return 'clarification_needed';
  return null;
};

const buildFeatureTags = (flags: {
  steps?: boolean;
  diagnostics?: boolean;
  clarifications?: boolean;
  ieSuggestions?: boolean;
}): PreviewFeatureTag[] => {
  const tags: PreviewFeatureTag[] = [];
  if (flags.steps) tags.push('steps');
  if (flags.diagnostics) tags.push('diagnostics');
  if (flags.clarifications) tags.push('clarifications');
  if (flags.ieSuggestions) tags.push('ie_suggestions');
  return tags;
};

const buildCaseContextSnapshot = (steps: TestStep[], caseName: string, caseDescription: string, caseId?: number | null, fullSequence: TestStep[] = steps): string => {
  const headerParts: string[] = [];
  if (caseName?.trim()) headerParts.push(`Name: ${caseName.trim()}`);
  if (caseId) headerParts.push(`Case ID: ${caseId}`);
  if (caseDescription?.trim()) headerParts.push(`Description: ${caseDescription.trim()}`);
  if (!steps.length) {
    headerParts.push('Steps: empty');
    return headerParts.join('\n');
  }
  const summaries = steps.map((step, selectedIndex) => {
    const idx = previewStepIndex(step, fullSequence, selectedIndex);
    if (step.type !== 'message') return summarizeStepForContext(step, idx);
    const messageStep = step as MessageStep;
    const lines = [
      summarizeStepForContext(step, idx),
      `   step_id: ${messageStep.id}`,
      `   message_id: ${messageStep.messageId || messageStep.id}`,
      `   definition: source=${messageStep.librarySource || 'unknown'}; status=${messageStep.docStatus || 'unknown'}`,
    ];
    const reference = messageStep.primary_ref;
    if (reference) {
      const refText = [reference.ts, reference.section, reference.clause, reference.version, reference.release]
        .filter(Boolean)
        .join(' ');
      if (refText) lines.push(`   primary_ref: ${refText}`);
    }
    const capture = messageStep.capture;
    if (capture) {
      for (const reference of capture.sourceCaseRefs ?? []) {
        // Keep the exact archive identity in the capture object for validation,
        // while giving the assistant the same readable case title shown in UI.
        lines.push(`   source_case_anchor: ${caseName || 'Current case'} / ${reference.sourceObjectId} / step ${reference.ordinal}: ${reference.name}; flow anchor only; strict IE status=${reference.strictIEStatus}`);
      }
      const evidence = [capture.evidenceKind, capture.evidenceBasis, capture.evidenceRef]
        .filter(Boolean)
        .join(' | ');
      if (evidence) lines.push(`   capture_evidence: ${evidence}`);
      if (capture.messageIds?.length) lines.push(`   captured_message_ids: ${capture.messageIds.join(', ')}`);
      if (capture.frames?.length) lines.push(`   capture_frames: ${capture.frames.join(', ')}`);
      if (capture.sourcePcapUrl) lines.push(`   source_pcap: ${capture.sourcePcapUrl}`);
      if (capture.pcapSha256) lines.push(`   pcap_sha256: ${capture.pcapSha256}`);
      let fieldCount = 0;
      const addCapturedFields = (nodes: IENode[], path: string[] = []) => {
        for (const node of nodes) {
          if (fieldCount >= 32) break;
          const nextPath = [...path, node.label];
          if (node.type === 'container') addCapturedFields(node.children ?? [], nextPath);
          else {
            lines.push(`   captured_field: ${nextPath.join(' / ')} = ${String(node.value ?? '').slice(0, 500)}`);
            fieldCount += 1;
          }
        }
      };
      addCapturedFields(capture.fields ?? []);
    } else {
      lines.push('   capture_evidence: none attached; this is a case-flow definition');
    }
    let truthCount = 0;
    const addTruth = (nodes: IENode[], path: string[] = []) => {
      for (const node of nodes) {
        const nextPath = [...path, node.label].filter(Boolean);
        if (node.description?.trim() && truthCount < 8 && (!messageStep.capture || node.descriptionSource === 'truth' || node.decoderDescription)) {
          lines.push(`   ie_truth: ${nextPath.join(' / ')} - ${node.description.trim()}`);
          truthCount += 1;
        }
        if (node.type === 'container' && node.children?.length && truthCount < 8) {
          addTruth(node.children, nextPath);
        }
      }
    };
    addTruth(messageStep.capture ? messageStep.capture.fields : [...(messageStep.mandatoryIEs || []), ...(messageStep.optionalIEs || [])]);
    return lines.join('\n');
  });
  const header = headerParts.length ? `${headerParts.join('\n')}\n` : '';
  const timeline = steps.length > 120 ? `${buildFlowTimeline(steps)}\n\nDetailed step context (may be truncated):\n` : '';
  return `${header}${timeline}Steps:\n${summaries.join('\n')}`;
};

const wrapContextBlock = (label: string, body?: string): string => {
  const trimmed = body?.trim();
  if (!trimmed) return '';
  return `[[${label}]]\n${trimmed}\n[[END_${label}]]`;
};

const MAX_PREVIEW_SNAPSHOT_STEPS = 60;

const buildPreviewSnapshot = (
  mode: PreviewPaneMode,
  previewEntry: AIPreviewEntry | null,
  workspaceSteps: TestStep[],
): string => {
  const lines: string[] = [`mode: ${mode}`];
  if (mode === 'workspace') {
    lines.push(`workspace_step_count: ${workspaceSteps.length}`);
    if (!workspaceSteps.length) {
      lines.push('status: empty');
    } else {
      lines.push('visible_steps:');
      workspaceSteps.slice(0, MAX_PREVIEW_SNAPSHOT_STEPS).forEach((step, idx) => {
        lines.push(summarizeStepForContext(step, idx));
      });
    }
    lines.push('preview_source: workspace_sequence (mirrors CASE_CONTEXT)');
    return lines.join('\n');
  }
  if (!previewEntry) {
    lines.push('status: empty');
    return lines.join('\n');
  }
  lines.push(`preview_id: ${previewEntry.id}`);
  if (previewEntry.title) {
    lines.push(`title: ${previewEntry.title}`);
  }
  if (previewEntry.intent) {
    lines.push(`intent: ${previewEntry.intent}`);
  }
  if (previewEntry.createdAt) {
    try {
      lines.push(`created_at: ${new Date(previewEntry.createdAt).toISOString()}`);
    } catch {
      lines.push(`created_at: ${previewEntry.createdAt}`);
    }
  }
  if (previewEntry.notes) {
    const headline = previewEntry.notes
      .split('\n')
      .map((line) => line.trim())
      .find((line) => line.length);
    if (headline) {
      lines.push(`notes: ${headline}`);
    }
  }
  const aiSteps = Array.isArray(previewEntry.displaySteps)
    ? previewEntry.displaySteps
    : Array.isArray(previewEntry.steps)
      ? previewEntry.steps
      : [];
  if (aiSteps.length) {
    lines.push('visible_steps:');
    aiSteps.slice(0, MAX_PREVIEW_SNAPSHOT_STEPS).forEach((step, idx) => {
      const resolvedId = step.messageId || step.message_id || step.id || `generated-${idx}`;
      const src = step.src || 'UE';
      const dst = step.dst || 'Network';
      const label = step.label || `Step ${idx + 1}`;
      const applyableFlag =
        Object.prototype.hasOwnProperty.call(step, 'applyable') && step.applyable === false ? ' | applyable=false' : '';
      lines.push(`${idx + 1}. ${src} -> ${dst} | ${label} | message_id=${resolvedId}${applyableFlag}`);
    });
    const remaining = aiSteps.length - Math.min(aiSteps.length, MAX_PREVIEW_SNAPSHOT_STEPS);
    if (remaining > 0) {
      lines.push(`... truncated ${remaining} additional steps`);
    }
  } else {
    lines.push('visible_steps: none');
  }
  return lines.join('\n');
};

const READ_ONLY_CORE_INTENTS: CoreIntent[] = ['explain_flow', 'troubleshoot', 'clarify', 'summarize'];

const CONTEXT_CHAR_BUDGET = 360_000;
const CODEX_CONTEXT_JSON_CHAR_BUDGET = 150_000;
const HISTORY_TURN_LIMIT = 6;
const HISTORY_SNIPPET_CHAR_LIMIT = 320;

const buildSessionSummary = (
  caseName: string,
  caseDescription: string,
  stepCount: number,
  previewMode: PreviewPaneMode,
  caseId?: number | null,
  qaOnly = false,
) => {
  const lines: string[] = [];
  lines.push(`Case name: ${caseName?.trim() || 'Untitled case'}`);
  if (caseId) lines.push(`Case ID: ${caseId}`);
  if (caseDescription?.trim()) {
    lines.push(`Description: ${caseDescription.trim()}`);
  }
  lines.push(`Workspace steps: ${stepCount}`);
  lines.push(qaOnly ? 'Assistant mode: read-only signaling-flow Q&A' : `Active preview mode: ${previewMode}`);
  return lines.join('\n');
};

const deriveEntryPoint = (selection?: PreviewSelection | null): EntryPoint => {
  if (!selection || !selection.items?.length) {
    return 'chat';
  }
  if (selection.items.some((item) => item.kind === 'ie_field' || item.kind === 'ie_trace')) {
    return 'ie_drawer';
  }
  if (selection.source === 'ai_preview') {
    return 'preview_selection';
  }
  if (selection.source === 'workspace') {
    return 'workspace_toolbar';
  }
  return 'chat';
};

const deriveAllowedIntents = (entryPoint: EntryPoint, focus: FocusExtractionResult): CoreIntent[] => {
  void entryPoint;
  void focus;
  return READ_ONLY_CORE_INTENTS;
};

const extractFocusContext = (selection?: PreviewSelection | null): FocusExtractionResult => {
  if (!selection || !selection.items?.length) {
    return { focusStepIds: [], focusMessageIds: [], focusIeIds: [] };
  }
  const stepIds = new Set<string>();
  const messageIds = new Set<string>();
  const ieIds = new Set<string>();
  const summaryLines: string[] = [];
  const ieLines: string[] = [];

  selection.items.forEach((item, idx) => {
    if (item.kind === 'message_step') {
      const label = item.label || `Item ${idx + 1}`;
      const identifier = item.messageId || item.stepUid || `${item.source}-${item.index}`;
      if (identifier) stepIds.add(String(identifier));
      if (item.messageId) messageIds.add(String(item.messageId));
      summaryLines.push(`${idx + 1}. Step: ${label} (message_id=${item.messageId ?? 'n/a'})`);
    } else if (item.kind === 'ie_field') {
      const ieId = item.label || (item.iePath ? item.iePath.join(' / ') : `ie_field_${idx + 1}`);
      ieIds.add(ieId);
      if (item.messageId) {
        messageIds.add(String(item.messageId));
        stepIds.add(String(item.messageId));
      }
      summaryLines.push(`${idx + 1}. IE: ${ieId} @ ${item.iePath?.join(' / ') ?? 'unknown path'}`);
      ieLines.push(
        [
          `IE: ${ieId}`,
          item.value !== undefined && item.value !== '' ? `value: ${item.value}` : null,
          item.iePath?.length ? `path: ${item.iePath.join(' / ')}` : null,
          item.messageId ? `message_id: ${item.messageId}` : null,
        ]
          .filter(Boolean)
          .join(' | '),
      );
    } else if (item.kind === 'ie_trace') {
      const ieId = item.ieName || `ie_trace_${idx + 1}`;
      ieIds.add(ieId);
      summaryLines.push(`${idx + 1}. Trace: ${ieId} (${item.occurrences?.length ?? 0} occurrences)`);
      if (item.occurrences?.length) {
        item.occurrences.forEach((occ) => {
          if (occ.messageId) {
            messageIds.add(String(occ.messageId));
            stepIds.add(String(occ.messageId));
          }
          ieLines.push(
            [
              `Trace ${ieId}`,
              occ.messageId ? `message_id: ${occ.messageId}` : null,
              typeof occ.index === 'number' ? `index: ${occ.index}` : null,
              occ.iePath?.length ? `path: ${occ.iePath.join(' / ')}` : null,
              occ.value !== undefined && occ.value !== '' ? `value: ${occ.value}` : null,
            ]
              .filter(Boolean)
              .join(' | '),
          );
        });
      }
    }
  });

  const summaryText = [`selection_id: ${selection.id}`, `title: ${selection.title}`, 'items:', ...summaryLines].join('\n');
  const ieDetailsText = ieLines.length ? ieLines.join('\n') : undefined;

  return {
    summaryText,
    ieDetailsText,
    focusStepIds: Array.from(stepIds),
    focusMessageIds: Array.from(messageIds),
    focusIeIds: Array.from(ieIds),
  };
};

const buildCodexFocusHint = (selection?: PreviewSelection | null): string => {
  if (!selection?.items?.length) return '';
  const lines = [
    'UI focus locations (identifiers only; inspect evidence with case tools):',
    `selection_id=${selection.id}`,
    `source=${selection.source}`,
  ];
  if (selection.title?.trim()) lines.push(`title=${selection.title.trim().slice(0, 160)}`);
  let remaining = 12;
  selection.items.slice(0, 12).forEach((item, index) => {
    if (remaining <= 0) return;
    if (item.kind === 'message_step') {
      lines.push(`- Step ${item.index + 1} step_uid=${item.stepUid || 'n/a'} message_id=${item.messageId || 'n/a'}`);
      remaining -= 1;
    } else if (item.kind === 'ie_field') {
      lines.push(`- Step ${item.index + 1} step_uid=${item.stepUid || 'n/a'} message_id=${item.messageId || 'n/a'} ie=${item.iePath?.join(' / ') || item.label || 'n/a'}`);
      remaining -= 1;
    } else {
      item.occurrences.slice(0, remaining).forEach((occurrence) => {
        lines.push(`- Step ${occurrence.index + 1} step_uid=${occurrence.stepUid || 'n/a'} message_id=${occurrence.messageId || 'n/a'} ie=${occurrence.iePath?.join(' / ') || item.ieName || 'n/a'}`);
        remaining -= 1;
      });
    }
  });
  if (remaining === 0 || selection.items.length > 12) lines.push('- additional UI focus items omitted');
  return lines.join('\n').slice(0, 4_000);
};

const buildAssistantControlPayload = (
  taskHint: TaskHint,
  entryPoint: EntryPoint,
  allowedIntents: CoreIntent[],
  focus: FocusExtractionResult,
  selection?: PreviewSelection | null,
  extra?: {
    editTarget?: EditTarget;
    previewActionHint?: PreviewActionHint;
    activePreviewId?: string | null;
    priorStepCount?: number;
    expectedChange?: ExpectedChangeHint;
  },
): AssistantRequestControl => {
  const payload: AssistantRequestControl = {
    entry_point: entryPoint,
    task_hint: taskHint,
    allowed_intents: Array.from(new Set(allowedIntents)),
  };
  if (focus.focusStepIds.length) payload.focus_step_ids = focus.focusStepIds;
  if (focus.focusMessageIds.length) payload.focus_message_ids = focus.focusMessageIds;
  if (focus.focusIeIds.length) payload.focus_ie_ids = focus.focusIeIds;
  if (selection?.previewId) payload.focus_preview_id = selection.previewId;
  if (extra?.editTarget) payload.edit_target = extra.editTarget;
  if (extra?.previewActionHint) payload.preview_action_hint = extra.previewActionHint;
  if (!selection?.previewId && extra?.activePreviewId && extra.editTarget === 'ai_preview') {
    payload.focus_preview_id = extra.activePreviewId;
  }
  if (extra?.expectedChange) {
    // TODO: once Intent AI owns change_kind, drop legacy expected_change and rely on user_change_hint.
    payload.user_change_hint = mapExpectedChangeToChangeKind(extra.expectedChange);
  }
  if (typeof extra?.priorStepCount === 'number' && !Number.isNaN(extra.priorStepCount)) {
    payload.prior_step_count = extra.priorStepCount;
  }
  if (extra?.expectedChange) {
    payload.expected_change = extra.expectedChange;
  }
  return payload;
};

const buildHistorySummary = (history: ChatMessage[]): string => {
  if (!history.length) return '';
  const lines: string[] = [];
  let userCount = 0;
  let assistantCount = 0;
  for (let idx = history.length - 1; idx >= 0 && lines.length < HISTORY_TURN_LIMIT; idx -= 1) {
    const msg = history[idx];
    const isUser = msg.role === 'user';
    const snippetSource = (isUser ? msg.content : msg.data?.naturalLanguage || msg.content || msg.data?.notes || '') || '';
    const sanitized = snippetSource.replace(/\s+/g, ' ').trim().slice(0, HISTORY_SNIPPET_CHAR_LIMIT);
    if (isUser) {
      userCount += 1;
      lines.unshift(`User#${userCount}: ${sanitized || '(no text provided)'}`);
    } else {
      assistantCount += 1;
      lines.unshift(`Assistant#${assistantCount}: ${sanitized || '(no response text)'}`);
    }
  }
  return lines.join('\n');
};

const parseErrorResponse = async (response: Response): Promise<string> => {
  const raw = await response.text();
  if (!raw) {
    return `${response.status} ${response.statusText || 'Request failed'}`;
  }
  try {
    const parsed = JSON.parse(raw);
    if (parsed?.message) return parsed.message;
    if (parsed?.error) return String(parsed.error);
  } catch {
    /* ignore */
  }
  return raw;
};

const OPTIMIZE_PROMPT = `
You are a senior 3GPP verification engineer. The user is handing you a JSON object with "items":[{"uid","message_id","ie_values":[{"key","value"}]}].
Your job: decide if every recurring IE value stays aligned across the flow.
Return ONLY valid JSON with this exact shape (no prose, no Markdown):
{
  "suggestions":[{"uid":"string","message_id":"string","overrides":{"IE":"value"},"reason":"string"}],
  "conflicts":[{"ie":"string","details":"string"}],
  "alignments":{"IE":"value"}
}
Guidance:
1. Treat message_id as the authoritative hint for interface + semantics. Use domain knowledge: subscriber IDs (IMSI, SUPI, GUTI), UE/RAN IDs (S-TMSI, MME UE S1AP ID, eNB UE S1AP ID), session/tunnel IDs (TEID, EPS Bearer ID, QCI) and authentication material must stay consistent unless the procedure explicitly reassigns them. Location IDs (TAI, ECGI) may change when mobility occurs—only flag if the direction contradicts the message (e.g., TAU returning to an older TAI).
2. When you see conflicting values, propose an override back to the earlier authoritative value and cite the specific message or spec clause in "reason".
3. Use "conflicts" for structural issues (missing IE, mutually exclusive values) and "alignments" to echo IEs that already match the reference value so the UI can highlight healthy items.
4. If absolutely everything is already consistent, leave suggestions/conflicts empty but still return the JSON object.
`;

export default function AIChat(props: AIChatProps) {
  const { user, token } = useAuth();
  return <AIChatSession key={JSON.stringify([user?.id ?? null, token, props.conversationId])} {...props} />;
}

function AIChatSession({
  onApplySequence,
  onApplyOptimization,
  activeSequence,
  caseId,
  caseRevision,
  captureSelection,
  caseName,
  caseDescription,
  conversationId,
  activeConversation,
  onPreviewFlow,
  previewMode,
  currentPreviewEntry,
  onClearPreview,
  focusedMessageId,
  onFocusMessage,
  pendingSelection,
  onClearPendingSelection,
  focusChatMessageId,
  onExplanationsUpdate,
  promptSuggestion,
  onPromptSuggestionConsumed,
  currentSelection,
  selectionMessageStep,
  onShowConversationDrawer,
  onOpenPreview,
  readOnly = false,
  qaOnly = false,
  persistQueueHandle,
  onQueueSyncedChange,
}: AIChatProps) {
  const { token, user, logout } = useAuth();
  const ownerId = user?.id ?? null;
  const ownerScope = chatOwnerScope(ownerId);
  const sessionStore = useMemo(() => createChatSessionStore(ownerId), [ownerId]);
  const { buildInitialSessionSnapshot, getMemoryChatSession, persistMemoryChatSession,
    loadTaskHintPreference, persistTaskHintPreference, persistChatSession, clearStoredChatSession } = sessionStore;
  const historyScope = JSON.stringify([ownerScope, conversationId, token]);
  const currentHistoryScopeRef = useRef(historyScope);
  currentHistoryScopeRef.current = historyScope;
  const lifecycle = useMemo(() => ({ active: true, controllers: new Set<AbortController>(), timers: new Set<ReturnType<typeof setTimeout>>() }), [historyScope]);
  const currentLifecycle = useRef(lifecycle);
  currentLifecycle.current = lifecycle;
  const isCurrentSession = useCallback(() => lifecycle.active && currentLifecycle.current === lifecycle, [lifecycle]);
  useIsomorphicLayoutEffect(() => {
    lifecycle.active = true;
    return () => {
      lifecycle.active = false;
      for (const controller of lifecycle.controllers) controller.abort();
      for (const timer of lifecycle.timers) clearTimeout(timer);
      lifecycle.controllers.clear(); lifecycle.timers.clear();
    };
  }, [lifecycle]);
  const { confirm } = useConfirm();
  const shouldPersistLocally = true;
  const isReadOnly = Boolean(readOnly);
  const [serverChatProvider, setServerChatProvider] = useState<'unknown' | 'upstream' | 'codex'>('unknown');
  const assistantCapture = captureSelection?.capture;
  const captureScope = assistantCapture?.assetId && assistantCapture.pcapSha256 && assistantCapture.decodeRevision
    && assistantCapture.messageIds.length === 1 && (!caseId || caseRevision)
    ? {
        assetId: assistantCapture.assetId,
        pcapSha256: assistantCapture.pcapSha256,
        decodeRevision: assistantCapture.decodeRevision,
        messageId: assistantCapture.messageIds[0],
        ...(caseId ? { caseId, caseRevision } : {}),
      }
    : null;
  const captureScopeKey = captureScope && JSON.stringify([conversationId, captureScope]);
  const captureScopeRef = useRef(captureScopeKey);
  const captureContinuation = useRef<{ scope: string; token: string } | null>(null);
  useIsomorphicLayoutEffect(() => {
    captureScopeRef.current = captureScopeKey;
    captureContinuation.current = null;
  }, [captureScopeKey]);
  const workspaceMessageStepsForLinks = useMemo(
    () => activeSequence.filter((step): step is MessageStep => step.type === 'message'),
    [activeSequence],
  );
  const truthLinkedMessageCount = useMemo(
    () => workspaceMessageStepsForLinks.filter((step) =>
      (step.librarySource === 'core' || step.librarySource === 'ai') &&
      step.docStatus !== 'stub' && step.docStatus !== 'stub_invalid',
    ).length,
    [workspaceMessageStepsForLinks],
  );
  const hasRenderableTruth = truthLinkedMessageCount > 0;
  const [excludedSelectionIds, setExcludedSelectionIds] = useState<string[]>([]);
  const currentContextSelection = useMemo(
    () => qaOnly && !isSelectionInSequence(currentSelection, activeSequence) ? null : currentSelection,
    [activeSequence, currentSelection, qaOnly],
  );
  const pendingContextSelection = useMemo(
    () => qaOnly && !isSelectionInSequence(pendingSelection, activeSequence) ? undefined : pendingSelection,
    [activeSequence, pendingSelection, qaOnly],
  );
  useEffect(() => {
    if (qaOnly && pendingSelection && !pendingContextSelection) onClearPendingSelection?.();
  }, [onClearPendingSelection, pendingContextSelection, pendingSelection, qaOnly]);
  const questionSelection = [pendingContextSelection, currentContextSelection].find(
    (selection) => selection && !excludedSelectionIds.includes(selection.id),
  ) ?? undefined;
  const usesCaseWorkspaceAgent = qaOnly;
  const removeQuestionSelection = () => {
    setExcludedSelectionIds((previous) => [...new Set([
      ...previous,
      ...[pendingContextSelection, currentContextSelection].flatMap((selection) => selection ? [selection.id] : []),
    ])]);
    onClearPendingSelection?.();
  };
  const previewStepsForLinks = useMemo(() => {
    if (!currentPreviewEntry) return [];
    const display = Array.isArray(currentPreviewEntry.displaySteps) ? currentPreviewEntry.displaySteps : [];
    if (display.length) return display;
    return Array.isArray(currentPreviewEntry.steps) ? currentPreviewEntry.steps : [];
  }, [currentPreviewEntry]);
  const knownMessageIdsForLinks = useMemo(() => {
    const ids = new Set<string>();
    workspaceMessageStepsForLinks.forEach((step) => {
      if (step.messageId) ids.add(String(step.messageId));
    });
    previewStepsForLinks.forEach((step) => {
      if (step.id) ids.add(String(step.id));
    });
    return ids;
  }, [workspaceMessageStepsForLinks, previewStepsForLinks]);

  const initialSessionRef = useRef<StoredChatSession | null>(null);
  const conversationHydratedRef = useRef<string | null>(null);
  if (!initialSessionRef.current || conversationHydratedRef.current !== historyScope) {
    initialSessionRef.current = buildInitialSessionSnapshot(conversationId, shouldPersistLocally);
    conversationHydratedRef.current = historyScope;
  }
  const initialMessages = stampMessagesWithConversation(
    normalizeMessagesClarifyingQuestions(
      initialSessionRef.current.messages && initialSessionRef.current.messages.length
        ? initialSessionRef.current.messages
        : [createWelcomeMessage(conversationId)],
    ),
    conversationId,
  );
  const [messages, setMessages] = useState<ChatMessage[]>(initialMessages);
  const visibleMessages = useMemo(() => {
    if (!qaOnly) return messages;
    const scoped = messages.filter((message) =>
      message.id.startsWith('welcome-') || isMessageInCaseScope(message, caseId, caseName),
    );
    return scoped.length ? scoped : [createWelcomeMessage(conversationId)];
  }, [caseId, caseName, conversationId, messages, qaOnly]);
  const visibleTranscriptMessages = useMemo(
    () => visibleMessages.filter((message) => !qaOnly || !(message.id.startsWith('welcome-') || message.id === 'welcome')),
    [qaOnly, visibleMessages],
  );
  const [input, setInput] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [isClearing, setIsClearing] = useState(false);
  const [clearError, setClearError] = useState<string | null>(null);
  const abortStreamRef = useRef<(() => void) | null>(null);
  const [apiSettings, setApiSettings] = useState<ApiSettings>(DEFAULT_SETTINGS);
  const [serverDefaults, setServerDefaults] = useState<ApiSettings>(DEFAULT_SETTINGS);
  const [settingsDraft, setSettingsDraft] = useState<ApiSettings>(DEFAULT_SETTINGS);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const closeSettings = useCallback(() => setSettingsOpen(false), []);
  const settingsDialogRef = useFocusTrap<HTMLDivElement>(settingsOpen, closeSettings);
  useBodyScrollLock(settingsOpen);
  const [usingCustomSettings, setUsingCustomSettings] = useState(false);
  const [serverHasKey, setServerHasKey] = useState<boolean | null>(null);
  const [serverDefaultMode, setServerDefaultMode] = useState<'pool' | 'single' | null>(null);
  const [pendingStoredSettings, setPendingStoredSettings] = useState<ApiSettings | null>(null);
  const [upstreamProbeLoading, setUpstreamProbeLoading] = useState(false);
  const [upstreamProbeResult, setUpstreamProbeResult] = useState<UpstreamProbeResult | null>(null);
  const [upstreamProbeError, setUpstreamProbeError] = useState<string | null>(null);
  const initialStreamPrefRef = useRef<{ value: boolean; stored: boolean } | null>(null);
  if (!initialStreamPrefRef.current) {
    initialStreamPrefRef.current = loadStreamPreference();
  }
  const [streamingEnabled, setStreamingEnabled] = useState<boolean>(initialStreamPrefRef.current!.value);
  const streamPrefUserDefinedRef = useRef<boolean>(initialStreamPrefRef.current!.stored);
  const [supportToken, setSupportToken] = useState<string | null>(null);
  const [needsPreviewActionChoice, setNeedsPreviewActionChoice] = useState(false);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const promptSuggestionRef = useRef<string | null>(null);
  const [tokenError, setTokenError] = useState<string | null>(null);
  const [authNotice, setAuthNotice] = useState<string | null>(null);

  const handleAuthExpired = useCallback(() => {
    if (!isCurrentSession()) return;
    setSupportToken(null);
    setTokenError(null);
    setAuthNotice('Your session expired. Please sign in again.');
    logout();
  }, [logout, isCurrentSession]);

  const initialTaskHint = initialSessionRef.current.taskHint ?? loadTaskHintPreference(conversationId) ?? 'auto';
  const [taskHint, setTaskHint] = useState<TaskHint>(initialTaskHint);
  const [lastIntent, setLastIntent] = useState<AssistantIntent | null>(initialSessionRef.current.lastIntent ?? null);
  const [pendingAttachments, setPendingAttachments] = useState<PendingAttachment[]>([]);
  const [attachmentError, setAttachmentError] = useState<string | null>(null);
  const [isDragActive, setIsDragActive] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const previewActionHintOverrideRef = useRef<PreviewActionHint | null>(null);
  const focusComposerEnd = useCallback(() => {
    if (typeof window === 'undefined') return;
    requestAnimationFrame(() => {
      if (inputRef.current) {
        const length = inputRef.current.value.length;
        inputRef.current.setSelectionRange(length, length);
        inputRef.current.focus();
      }
    });
  }, []);
  const getComposerValue = useCallback(() => inputRef.current?.value ?? input, [input]);
  const dragCounter = useRef(0);
  const streamBufferRef = useRef<Map<string, string>>(new Map());
  const agentActivityRef = useRef<Map<string, AgentActivity[]>>(new Map());
  const [isAtBottom, setIsAtBottom] = useState(true);
  const [hasNewMessages, setHasNewMessages] = useState(false);
  const [thinkingTickerText, setThinkingTickerText] = useState<string | null>(null);
  const [tickerDisplayText, setTickerDisplayText] = useState<string | null>(null);
  const [tickerOpacity, setTickerOpacity] = useState(0);
  const tickerSourceRef = useRef<{ telecom: string[]; quirky: string[] }>({
    telecom: FALLBACK_TELECOM_TICKERS,
    quirky: FALLBACK_QUIRKY_TICKERS,
  });
  const tickerBucketsRef = useRef<TickerBuckets | null>(null);
  if (!tickerBucketsRef.current) {
    tickerBucketsRef.current = {
      telecom: shuffleTickerEntries(tickerSourceRef.current.telecom),
      quirky: shuffleTickerEntries(tickerSourceRef.current.quirky),
    };
  }
  const tickerCategoryRef = useRef<'telecom' | 'quirky'>(Math.random() > 0.5 ? 'telecom' : 'quirky');
  const tickerTimerRef = useRef<number | null>(null);
  const tickerFadeTimerRef = useRef<number | null>(null);

  useEffect(() => {
    let cancelled = false;
    const loadTickerSource = async () => {
      try {
        const res = await fetch(thinkingTickerUrl);
        if (!res.ok) return;
        const payload: unknown = await res.json();
        if (!Array.isArray(payload)) return;

        const telecom: string[] = [];
        const quirky: string[] = [];
        payload.forEach((entry) => {
          if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return;
          const record = entry as Record<string, unknown>;
          const category = record.category;
          const text = record.text;
          if (typeof category !== 'string' || typeof text !== 'string') return;
          if (category === 'telecom') telecom.push(text);
          else if (category === 'quirky') quirky.push(text);
        });

        const nextTelecom = normalizeTickerSource(telecom, FALLBACK_TELECOM_TICKERS);
        const nextQuirky = normalizeTickerSource(quirky, FALLBACK_QUIRKY_TICKERS);
        if (cancelled) return;
        tickerSourceRef.current = { telecom: nextTelecom, quirky: nextQuirky };
        if (tickerBucketsRef.current) {
          tickerBucketsRef.current.telecom = shuffleTickerEntries(nextTelecom);
          tickerBucketsRef.current.quirky = shuffleTickerEntries(nextQuirky);
        }
      } catch {
        /* ignore */
      }
    };
    void loadTickerSource();
    return () => {
      cancelled = true;
    };
  }, []);
  const applySessionSnapshot = useCallback(
    (snapshot: StoredChatSession, fallbackHint?: TaskHint | null) => {
      const normalizedMessages =
        snapshot.messages && snapshot.messages.length
          ? normalizeMessagesClarifyingQuestions(snapshot.messages)
          : [createWelcomeMessage(conversationId)];
      const stampedMessages = stampMessagesWithConversation(normalizedMessages, conversationId);
      const resolvedHint = snapshot.taskHint ?? fallbackHint ?? loadTaskHintPreference(conversationId) ?? 'auto';
      setMessages(stampedMessages);
      setTaskHint(resolvedHint);
      setLastIntent(snapshot.lastIntent ?? null);
      initialSessionRef.current = {
        messages: stampedMessages,
        taskHint: resolvedHint,
        lastIntent: snapshot.lastIntent ?? null,
      };
      conversationHydratedRef.current = historyScope;
    },
  [conversationId],
);

  const hydrateLocalSession = useCallback(() => {
    if (token) return;
    const snapshot = buildInitialSessionSnapshot(conversationId, true);
    applySessionSnapshot(snapshot);
  }, [token, conversationId, applySessionSnapshot]);
  const normalizeServerMessage = useCallback(
    (raw: unknown): ChatMessage => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return createWelcomeMessage(conversationId);
      }
      const record = raw as Record<string, unknown>;
      const getString = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);
      const getNumber = (value: unknown): number | undefined =>
        typeof value === 'number' && Number.isFinite(value) ? value : undefined;

      const attachments: ChatAttachment[] = Array.isArray(record.attachments)
        ? record.attachments
            .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object' && !Array.isArray(item)))
            .map((item, index) => {
              const kind = item.kind;
              const resolvedKind: AttachmentKind = kind === 'image' || kind === 'other' ? kind : 'other';
              return {
                id: getString(item.id) ?? `attachment-${index}`,
                name: getString(item.name) ?? `attachment-${index + 1}`,
                kind: resolvedKind,
                size: getNumber(item.size) ?? 0,
              };
            })
        : [];

      const attachmentSummaryCandidate = record.attachmentSummary ?? record.attachment_summary;
      const attachmentSummary =
        attachmentSummaryCandidate && typeof attachmentSummaryCandidate === 'object' && !Array.isArray(attachmentSummaryCandidate)
          ? (attachmentSummaryCandidate as PreviewAttachmentSummary)
          : undefined;
      const serverData = record.data ?? record.message_data;
      const data =
        serverData && typeof serverData === 'object' && !Array.isArray(serverData)
          ? (serverData as ChatMessage['data'])
          : undefined;
      const timestamp = getNumber(record.timestamp) ?? getNumber(record.client_timestamp) ?? Date.now();
      const sequenceNumber = getNumber(record.sequenceNumber) ?? getNumber(record.sequence_number);

      const normalizedMessage: ChatMessage = {
        id: getString(record.id) || getString(record.message_uid) || `restored-${Math.random().toString(36).slice(2)}`,
        role: record.role === 'assistant' ? 'assistant' : 'user',
        content: getString(record.content) ?? '',
        timestamp,
        conversationId,
        contextSnapshot: getString(record.contextSnapshot) ?? getString(record.context_snapshot) ?? '',
        previewSnapshot: getString(record.previewSnapshot) ?? getString(record.preview_snapshot) ?? '',
        controlJson: getString(record.controlJson) ?? getString(record.control_json),
        sessionSummary: getString(record.sessionSummary) ?? getString(record.session_summary),
        historySummary: getString(record.historySummary) ?? getString(record.history_summary),
        focusSummary: getString(record.focusSummary) ?? getString(record.focus_summary),
        focusIE: getString(record.focusIE) ?? getString(record.focus_ie),
        attachments: attachments.length ? attachments : undefined,
        attachmentSummary,
        sequenceNumber,
        data,
      };
      return normalizeMessageClarifyingQuestions(normalizedMessage);
    },
    [conversationId],
  );

  const hydratedHistoryScopeRef = useRef<string | null>(null);
  const fetchChatHistory = useCallback(async () => {
    if (!token) return;
    const requestScope = historyScope;
    const initialIds = new Set((getMemoryChatSession(conversationId)?.messages ?? initialSessionRef.current?.messages ?? []).map(message => message.id));
    try {
      const res = await fetch(`/api/ai/chat/history?conversationId=${encodeURIComponent(conversationId)}`, {
        headers: {
          Authorization: `Bearer ${token}`,
        },
      });
      if (!isCurrentSession()) return;
      if (res.status === 401) {
        handleAuthExpired();
        return;
      }
      if (!res.ok) {
        const text = await res.text();
        throw new Error(text || 'Failed to load chat history');
      }
      const data = await res.json();
      await persistQueueHandle.whenReady?.();
      if (!isCurrentSession() || currentHistoryScopeRef.current !== requestScope) return;
      if (Array.isArray(data.messages)) {
        const restored = data.messages.map(normalizeServerMessage);
        const remoteMessages = restored.length ? restored : [createWelcomeMessage(conversationId)];
        let stampedRemote = stampMessagesWithConversation(remoteMessages, conversationId);
        const cached = getMemoryChatSession(conversationId) ?? sessionStore.loadStoredChatSession(conversationId);
        // Only this owner's unsaved snapshots and work submitted during this read
        // augment authoritative remote history. Never auto-upload a cached transcript.
        const pending = persistQueueHandle.exportJobs(Number.MAX_SAFE_INTEGER)
          .filter(job => job.conversationId === conversationId).map(job => job.message);
        const newlyAuthored = (cached?.messages ?? []).filter(message => !initialIds.has(message.id));
        const merged = new Map(stampedRemote.map(message => [message.id, message]));
        for (const message of [...pending, ...newlyAuthored]) merged.set(message.id, message);
        stampedRemote = [...merged.values()].sort((a, b) => a.timestamp - b.timestamp);
        if (stampedRemote.length > 1) stampedRemote = stampedRemote.filter(message => !message.id.startsWith('welcome-') && message.id !== 'welcome');
        setMessages(stampedRemote);
        conversationHydratedRef.current = historyScope;
        const lastAssistant = [...stampedRemote].reverse().find((msg) => msg.role === 'assistant' && msg.data?.intent);
        if (lastAssistant?.data?.intent) {
          setLastIntent(normalizeAssistantIntentValue(lastAssistant.data.intent));
        }
        persistMemoryChatSession(conversationId, {
          messages: stampedRemote,
          taskHint,
          lastIntent: lastAssistant?.data?.intent
            ? normalizeAssistantIntentValue(lastAssistant.data.intent)
            : cached?.lastIntent ?? null,
        });
      }
    } catch (error) {
      console.warn('Failed to load chat history', error);
    }
  }, [token, normalizeServerMessage, conversationId, taskHint, persistQueueHandle, handleAuthExpired]);

  useIsomorphicLayoutEffect(() => {
    // Queue progress and task-hint updates change callbacks, not the conversation.
    // Rehydrating on those renders erases freshly submitted questions and answers.
    if (hydratedHistoryScopeRef.current === historyScope) return;
    hydratedHistoryScopeRef.current = historyScope;
    if (!token) {
      hydrateLocalSession();
      return;
    }
    const prefHint = loadTaskHintPreference(conversationId);
    conversationHydratedRef.current = historyScope;
    const cached = getMemoryChatSession(conversationId) ?? sessionStore.loadStoredChatSession(conversationId);
    if (cached) {
      applySessionSnapshot(cached, prefHint ?? 'auto');
    } else {
      applySessionSnapshot(
        {
          messages: [createWelcomeMessage(conversationId)],
          taskHint: prefHint ?? 'auto',
          lastIntent: null,
        },
        prefHint ?? 'auto',
      );
    }
    fetchChatHistory();
  }, [token, conversationId, historyScope, fetchChatHistory, hydrateLocalSession, applySessionSnapshot]);

  const messagesRef = useRef<ChatMessage[]>([]);
  const messageRegistryRef = useRef<Map<string, ChatMessage>>(new Map());
  const cacheMessageSnapshot = useCallback((message?: ChatMessage | null) => {
    if (!message?.id) return;
    messageRegistryRef.current.set(message.id, message);
  }, []);
  useEffect(() => {
    messagesRef.current = messages;
    messages.forEach((msg) => {
      cacheMessageSnapshot(msg);
    });
  }, [messages, cacheMessageSnapshot]);

  useEffect(() => {
    if (!qaOnly || !onExplanationsUpdate) return;
    const latest = messages[messages.length - 1];
    const explanations = latest?.role === 'assistant' && !latest.data?.isStreaming
      ? latest.data?.explanations ?? EMPTY_AI_EXPLANATIONS
      : EMPTY_AI_EXPLANATIONS;
    onExplanationsUpdate(explanations);
  }, [messages, onExplanationsUpdate, qaOnly]);

  useEffect(() => {
    if (!onQueueSyncedChange) return;
    const handler = (messageId: string) => {
      messageRegistryRef.current.delete(messageId);
    };
    onQueueSyncedChange(handler);
    return () => {
      onQueueSyncedChange(null);
    };
  }, [onQueueSyncedChange]);

  const queueState = persistQueueHandle?.queueState ?? defaultQueueSnapshot;
  const enqueuePersistJob = useCallback(
    (message: ChatMessage, overrideConversationId?: string) => {
      persistQueueHandle?.enqueueJob?.(message, overrideConversationId);
    },
    [persistQueueHandle],
  );
  const forceFlush = useCallback(() => {
    persistQueueHandle?.forceFlush?.();
  }, [persistQueueHandle]);

  const persistChatMessageRemote = useCallback(
    (message: ChatMessage, overrideConversationId?: string) => {
      if (!token) return;
      const targetConversationId = overrideConversationId ?? message.conversationId ?? conversationId;
      if (!targetConversationId) {
        console.warn('Failed to persist chat message: missing conversation context', message.id);
        return;
      }
      const stamped = stampConversationId(message, targetConversationId);
      enqueuePersistJob(stamped, targetConversationId);
    },
    [token, conversationId, enqueuePersistJob],
  );

  const clearChatHistoryRemote = useCallback(async () => {
    if (!token) return;
    const response = await fetch(`/api/ai/chat/history?conversationId=${encodeURIComponent(conversationId)}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!response.ok) throw new Error(await parseErrorResponse(response));
  }, [token, conversationId]);

  const schedulePersistById = useCallback(
    (messageId: string, targetConversationId?: string) => {
      if (!token || !isCurrentSession()) return;
      let attempt = 0;
      const later = (callback: () => void, delay: number) => {
        const timer = setTimeout(() => { lifecycle.timers.delete(timer); callback(); }, delay);
        lifecycle.timers.add(timer);
      };
      const persistWhenReady = () => {
        if (!token || !isCurrentSession()) return;
        const liveMessage = messagesRef.current.find((msg) => msg.id === messageId);
        const cachedMessage = messageRegistryRef.current.get(messageId);
        const candidate = liveMessage || cachedMessage;
        const streaming = candidate?.data?.isStreaming === true;
        const resolvedConversationId =
          targetConversationId ?? candidate?.conversationId ?? cachedMessage?.conversationId;
        if (candidate && !streaming) {
          persistChatMessageRemote(candidate, resolvedConversationId);
          return;
        }
        attempt += 1;
        if (attempt >= REMOTE_PERSIST_MAX_ATTEMPTS) {
          console.warn('Remote persist skipped: message not ready', messageId);
          return;
        }
        later(persistWhenReady, REMOTE_PERSIST_RETRY_DELAY_MS * Math.max(1, attempt));
      };
      later(persistWhenReady, 0);
    },
    [token, persistChatMessageRemote],
  );
  useEffect(() => {
    if (!promptSuggestion) return;
    if (promptSuggestionRef.current === promptSuggestion.id) return;
    setInput(promptSuggestion.text);
    promptSuggestionRef.current = promptSuggestion.id;
    onPromptSuggestionConsumed?.(promptSuggestion.id);
  }, [promptSuggestion, onPromptSuggestionConsumed]);
  useEffect(() => {
    if (!tickerBucketsRef.current) return;
    if (!isLoading) {
      setThinkingTickerText(null);
      if (tickerTimerRef.current !== null) {
        window.clearInterval(tickerTimerRef.current);
        tickerTimerRef.current = null;
      }
      return;
    }
    const drawNextTickerLine = () => {
      const nextCategory = tickerCategoryRef.current === 'telecom' ? 'quirky' : 'telecom';
      tickerCategoryRef.current = nextCategory;
      const buckets = tickerBucketsRef.current!;
      if (!buckets[nextCategory].length) {
        const sources = tickerSourceRef.current;
        buckets[nextCategory] =
          nextCategory === 'telecom'
            ? shuffleTickerEntries(sources.telecom)
            : shuffleTickerEntries(sources.quirky);
      }
      return (
        buckets[nextCategory].pop() ??
        (nextCategory === 'telecom' ? FALLBACK_TELECOM_TICKERS[0] : FALLBACK_QUIRKY_TICKERS[0])
      );
    };
    const firstLine = drawNextTickerLine();
    if (firstLine) {
      setThinkingTickerText(firstLine);
    }
    const timerId = window.setInterval(() => {
      const nextLine = drawNextTickerLine();
      if (nextLine) {
        setThinkingTickerText(nextLine);
      }
    }, THINKING_TICKER_INTERVAL_MS);
    tickerTimerRef.current = timerId;
    return () => {
      window.clearInterval(timerId);
      tickerTimerRef.current = null;
    };
  }, [isLoading]);
  useEffect(() => {
    if (typeof window === 'undefined') {
      setTickerDisplayText(thinkingTickerText);
      setTickerOpacity(thinkingTickerText ? 1 : 0);
      return;
    }

    if (tickerFadeTimerRef.current) {
      window.clearTimeout(tickerFadeTimerRef.current);
      tickerFadeTimerRef.current = null;
    }

    // Use the functional state form so we don't depend on `tickerDisplayText` in this effect.
    setTickerDisplayText((prevDisplayed) => {
      if (prevDisplayed) {
        setTickerOpacity(0);
        tickerFadeTimerRef.current = window.setTimeout(() => {
          setTickerDisplayText(thinkingTickerText);
          if (thinkingTickerText) {
            requestAnimationFrame(() => {
              setTickerOpacity(1);
            });
          }
          tickerFadeTimerRef.current = null;
        }, 500);
        return prevDisplayed;
      }

      if (thinkingTickerText) {
        setTickerOpacity(0);
        tickerFadeTimerRef.current = window.setTimeout(() => {
          setTickerOpacity(1);
          tickerFadeTimerRef.current = null;
        }, 50);
        return thinkingTickerText;
      }

      setTickerOpacity(0);
      return null;
    });

    return () => {
      if (tickerFadeTimerRef.current) {
        window.clearTimeout(tickerFadeTimerRef.current);
      }
    };
  }, [thinkingTickerText]);
  const previewContextRef = useRef<Map<string, PreviewFlowContext>>(new Map());
  const chatListRef = useRef<HTMLDivElement>(null);
  const queuePendingCount = queueState.pending + queueState.running + queueState.waiting;
  const queueHasError = queueState.error > 0;
  const showQueueBanner = Boolean(token && (queuePendingCount > 0 || queueHasError));
  const [highlightedChatId, setHighlightedChatId] = useState<string | null>(null);
  const scrollToBottom = useCallback(
    (smooth = true) => {
      const container = chatListRef.current;
      if (!container) {
        messagesEndRef.current?.scrollIntoView({ behavior: scrollBehaviorForMotion(smooth) });
        return;
      }
      container.scrollTo({
        top: container.scrollHeight,
        behavior: scrollBehaviorForMotion(smooth),
      });
      setHasNewMessages(false);
      setIsAtBottom(true);
    },
    [],
  );

  const inferPreviewActionHintFromText = (text: string | undefined): PreviewActionHint | null => {
    if (!text) return null;
    const lowered = text.toLowerCase();
    const includesAny = (tokens: string[]) => tokens.some((token) => lowered.includes(token));
    if (includesAny(['append', 'add', 'extend', 'continue', 'follow-up', 'follow up'])) return 'append';
    if (includesAny(['replace', 'overwrite', 'redo', 'rewrite', 'swap out'])) return 'replace';
    if (includesAny(['branch', 'new flow', 'new draft', 'separate', 'independent', 'new version'])) return 'branch';
    if (includesAny(['keep', 'no change', 'skip', 'hold'])) return 'keep';
    return null;
  };

  useEffect(() => {
    const container = chatListRef.current;
    if (!container) return;
    const handleScroll = () => {
      const { scrollHeight, scrollTop, clientHeight } = container;
      const distance = scrollHeight - scrollTop - clientHeight;
      const atBottom = distance < 120;
      setIsAtBottom(atBottom);
      if (atBottom) {
        setHasNewMessages(false);
      }
    };
    handleScroll();
    container.addEventListener('scroll', handleScroll, { passive: true });
    return () => {
      container.removeEventListener('scroll', handleScroll);
    };
  }, [conversationId]);

  useEffect(() => {
    setIsAtBottom(true);
    setHasNewMessages(false);
  }, [conversationId]);

  const fetchSupportToken = useCallback(async (): Promise<string | null> => {
    if (!token) {
      setSupportToken(null);
      setTokenError(null);
      return null;
    }
    try {
      const res = await fetch('/api/ai/support', {
        headers: {
          Authorization: `Bearer ${token}`,
        },
      });
      if (!isCurrentSession()) return null;
      if (res.status === 401) {
        handleAuthExpired();
        return null;
      }
      if (!res.ok) throw new Error(await parseErrorResponse(res));
      const data = await res.json();
      if (!isCurrentSession()) return null;
      const nextSupportToken = typeof data?.token === 'string' ? data.token : null;
      setSupportToken(nextSupportToken);
      setTokenError(null);
      return nextSupportToken;
    } catch (error: unknown) {
      if (!isCurrentSession()) return null;
      console.warn('Failed to fetch AI support info', error);
      const message = error instanceof Error ? error.message : 'Failed to initialize AI assistant';
      setTokenError(message);
      return null;
    }
  }, [token, handleAuthExpired]);

  const ensureSupportToken = useCallback(async (): Promise<string | null> => {
    if (supportToken) return supportToken;
    return fetchSupportToken();
  }, [fetchSupportToken, supportToken]);

  useEffect(() => {
    if (token) {
      setAuthNotice(null);
    }
  }, [token]);

  useEffect(() => {
    let cancelled = false;
    const saved = loadSavedSettings(ownerId);
    if (saved) {
      const savedSettings = saved.settings;
      if (saved.requiresCustomKey && !saved.hasKey) {
        setPendingStoredSettings(savedSettings);
        console.warn('Saved custom API key could not be restored; please re-enter it in API Settings.');
      } else {
        setApiSettings(savedSettings);
        setUsingCustomSettings(true);
        setPendingStoredSettings(null);
      }
      if (!streamPrefUserDefinedRef.current) {
        setStreamingEnabled(savedSettings.stream);
      }
      streamPrefUserDefinedRef.current = true;
      persistStreamPreference(savedSettings.stream);
    }
    const fetchConfig = async () => {
      try {
        const res = await fetch('/api/config');
        if (!res.ok) return;
        const data = await res.json();
        if (cancelled) return;
        const normalized = mapServerConfig(data);
        setServerDefaults(normalized);
        setServerChatProvider(
          data?.ai_chat_provider === 'codex' || data?.ai_chat_provider === 'upstream'
            ? data.ai_chat_provider
            : 'unknown',
        );
        setServerHasKey(typeof data?.ai_has_key === 'boolean' ? data.ai_has_key : null);
        setServerDefaultMode(data?.ai_default_mode === 'pool' || data?.ai_default_mode === 'single' ? data.ai_default_mode : null);
        if (!saved) {
          setApiSettings(normalized);
        }
        if (!streamPrefUserDefinedRef.current) {
          setStreamingEnabled(normalized.stream);
        }
      } catch (err) {
        console.warn('Failed to load server config', err);
      }
    };
    fetchConfig();
    return () => {
      cancelled = true;
    };
  }, []);

  const lastMessageIdRef = useRef<string | null>(null);
  useEffect(() => {
    const lastMessage = visibleMessages[visibleMessages.length - 1];
    const lastMessageId = lastMessage?.id ?? null;
    const isWelcomeMessage = Boolean(
      lastMessage && (lastMessage.id.startsWith('welcome-') || lastMessage.id === 'welcome'),
    );
    if (qaOnly && isWelcomeMessage) {
      chatListRef.current?.scrollTo({ top: 0, behavior: 'auto' });
      setHasNewMessages(false);
      lastMessageIdRef.current = lastMessageId;
      return;
    }
    const isNewMessage = lastMessageId && lastMessageId !== lastMessageIdRef.current;
    if (!lastMessage) {
      lastMessageIdRef.current = null;
      scrollToBottom(false);
      return;
    }
    if (isNewMessage) {
      const userTriggered = lastMessage.role === 'user';
      if (isAtBottom || userTriggered) {
        scrollToBottom(userTriggered);
      } else {
        setHasNewMessages(true);
      }
      lastMessageIdRef.current = lastMessageId;
    }
  }, [chatListRef, isAtBottom, qaOnly, scrollToBottom, visibleMessages]);

  useEffect(() => {
    if (isCurrentSession() && conversationHydratedRef.current === historyScope && conversationId) {
      persistTaskHintPreference(conversationId, taskHint);
    }
  }, [conversationId, taskHint]);

  useEffect(() => {
    if (!shouldPersistLocally || !isCurrentSession() || conversationHydratedRef.current !== historyScope) return;
    persistChatSession(conversationId, messages, taskHint, lastIntent ?? null);
  }, [messages, taskHint, lastIntent, shouldPersistLocally, conversationId]);

useIsomorphicLayoutEffect(() => {
  if (!conversationId) return;
  if (conversationHydratedRef.current !== historyScope) return;
  persistMemoryChatSession(conversationId, { messages, taskHint, lastIntent });
}, [conversationId, messages, taskHint, lastIntent]);

  useEffect(() => {
    setPendingAttachments([]);
    setAttachmentError(null);
    setInput('');
  }, [conversationId]);

  useEffect(() => {
    if (!focusChatMessageId || !chatListRef.current) return;
    const container = chatListRef.current;
    const target = container.querySelector<HTMLElement>(`[data-chat-id="${focusChatMessageId}"]`);
    if (!target) return;
    
    // Use requestAnimationFrame to ensure we don't block the main thread
    requestAnimationFrame(() => {
      target.scrollIntoView({ behavior: scrollBehaviorForMotion(), block: 'center' });
      setHighlightedChatId(focusChatMessageId);
    });

    const timer = window.setTimeout(() => {
      setHighlightedChatId(null);
      // We don't clear the focus message ID here to prevent state loops/freezes.
      // The user can manually scroll away freely.
    }, 2000);
    
    return () => window.clearTimeout(timer);
  }, [focusChatMessageId]);

  const emitFocusMessage = useCallback(
    (next: string | null) => {
      onFocusMessage?.(next);
    },
    [onFocusMessage],
  );

  const markdownComponents = useMemo(
    () =>
      buildAIChatMarkdownComponents({
        previewMode,
        workspaceSteps: workspaceMessageStepsForLinks,
        previewSteps: previewStepsForLinks,
        onFocusMessage: emitFocusMessage,
      }),
    [emitFocusMessage, previewMode, previewStepsForLinks, workspaceMessageStepsForLinks],
  );

  const renderAssistantFeatureChips = (msg: ChatMessage) => {
    if (msg.role !== 'assistant') return null;
    const chips: { key: string; label: string; className: string }[] = [];
    const intentLabel = renderIntentLabel((msg.data?.intent as AssistantIntent | null) ?? null);
    if (intentLabel) {
      chips.push({ key: 'intent', label: intentLabel, className: 'bg-slate-100 text-slate-700 border-slate-200' });
    }
    const coreIntentSet = Array.isArray(msg.data?.coreIntents) ? Array.from(new Set(msg.data.coreIntents)) : [];
    coreIntentSet.forEach((coreIntent) => {
      if (!isCoreIntent(coreIntent)) return;
      const palette = renderCoreIntentPalette(coreIntent);
      if (!palette) return;
      chips.push({ key: `core-${coreIntent}`, label: palette.label, className: palette.className });
    });
    if (!qaOnly && msg.data?.test_case_steps?.length) {
      chips.push({ key: 'steps', label: 'Test case', className: 'bg-sky-100 text-sky-700 border-sky-200' });
    }
    if (msg.data?.diagnostics?.length) {
      chips.push({ key: 'diagnostics', label: 'Diagnostics', className: 'bg-amber-100 text-amber-700 border-amber-200' });
    }
    if (msg.data?.clarificationOptions?.length) {
      chips.push({ key: 'clarifications', label: 'Clarifications', className: 'bg-emerald-100 text-emerald-700 border-emerald-200' });
    }
    if (msg.data?.followups?.length) {
      chips.push({ key: 'followups', label: 'Next step', className: 'bg-purple-100 text-purple-700 border-purple-200' });
    }
    if (!chips.length) return null;
    return (
      <div className="mt-2 flex flex-wrap gap-1 text-[10px]">
        {chips.map((chip) => (
          <span
            key={`${msg.id}-${chip.key}`}
            className={clsx('inline-flex items-center gap-1 rounded-full border px-2 py-0.5 font-semibold', chip.className)}
          >
            <Sparkles size={10} />
            {chip.label}
          </span>
        ))}
      </div>
    );
  };

const buildClarificationId = (question: ClarifyingQuestion) => question.id || buildClarificationQuestionId(question.text);
const handleInsertClarifyingQuestion = useCallback(
  async (question: ClarifyingQuestion) => {
    const blockId = buildClarificationId(question);
    const snippet = buildClarificationBlock(question.text, blockId);
    const composerValue = getComposerValue();
    const blockExists = clarBlockExists(composerValue, blockId, question.text);
    if (blockExists) {
      const shouldReplace = await confirm({
        title: 'Replace existing answer?',
        description: 'This question already has an answer. Replace it with a fresh template?',
        confirmText: 'Replace',
        cancelText: 'Cancel',
      });
      if (!shouldReplace) return;
      setInput((prev) => {
        const { next } = replaceClarificationBlockText(prev, question.text, snippet, blockId);
        return next;
      });
      focusComposerEnd();
      return;
    }
    const nextValue = injectClarificationSnippetValue(composerValue, snippet, composerValue.trim().length === 0);
    setInput(nextValue);
    focusComposerEnd();
  },
  [confirm, focusComposerEnd, getComposerValue],
);

const handlePrefillClarificationAnswers = useCallback(
  async (questions: ClarifyingQuestion[]) => {
    if (!questions.length) return;
    const composerValue = getComposerValue();
    const missingIndices: number[] = [];
    const existingIndices: number[] = [];
    questions.forEach((question, idx) => {
      const blockId = buildClarificationId(question);
      if (clarBlockExists(composerValue, blockId, question.text)) {
        existingIndices.push(idx);
      } else {
        missingIndices.push(idx);
      }
    });
    let workingValue = composerValue;
    if (existingIndices.length) {
      const shouldReplace = await confirm({
        title: 'Replace existing answers?',
        description: 'Some questions already include answers. Replace them with empty templates?',
        confirmText: 'Replace',
        cancelText: 'Cancel',
      });
      if (shouldReplace) {
        existingIndices.forEach((idx) => {
          const blockId = buildClarificationId(questions[idx]);
          const block = buildClarificationBlock(questions[idx].text, blockId);
          const result = replaceClarificationBlockText(workingValue, questions[idx].text, block, blockId);
          workingValue = result.next;
        });
      }
    }
    if (missingIndices.length) {
      missingIndices.forEach((idx) => {
        const blockId = buildClarificationId(questions[idx]);
        const block = buildClarificationBlock(questions[idx].text, blockId);
        workingValue = injectClarificationSnippetValue(workingValue, block, !workingValue.trim());
      });
    }
    if (workingValue !== composerValue) {
      setInput(workingValue);
      focusComposerEnd();
    }
  },
  [confirm, focusComposerEnd, getComposerValue],
);

  const handleSubmit = async (e?: React.FormEvent, inputOverride?: string) => {
    e?.preventDefault();
    if (isReadOnly || isClearing || (qaOnly && activeSequence.length === 0)) return;
    const hasSendableAttachment = !qaOnly && pendingAttachments.length > 0;
    const submittedInput = inputOverride ?? input;
    if ((isLoading || (!submittedInput.trim() && !hasSendableAttachment))) return;
    setNeedsPreviewActionChoice(false);
    const selectionPayload = qaOnly ? questionSelection : pendingSelection;
    let serializedAttachments: SerializedAttachment[] = [];
    let attachmentMeta: ChatAttachment[] = [];
    if (hasSendableAttachment) {
      try {
        const serialized = await serializePendingAttachments();
        if (!isCurrentSession()) return;
        serializedAttachments = serialized.payload;
        attachmentMeta = serialized.meta;
      } catch (err) {
        console.error('Failed to read attachments', err);
        setAttachmentError('Failed to read attachments, please try again.');
        return;
      }
    }
    const focusContext = extractFocusContext(selectionPayload);
    const entryPoint = deriveEntryPoint(selectionPayload);
    const allowedIntents = deriveAllowedIntents(entryPoint, focusContext);
    const editTarget: EditTarget = qaOnly
      ? 'none'
      : previewMode === 'ai' && currentPreviewEntry
        ? 'ai_preview'
        : 'workspace';
    // Enforce active draft targeting when in AI mode
    const enforcedActivePreviewId = editTarget === 'ai_preview' ? currentPreviewEntry?.id ?? null : null;
    let previewActionHint: PreviewActionHint = qaOnly ? 'keep' : previewActionHintOverrideRef.current ?? 'auto';
    previewActionHintOverrideRef.current = null;
    if (editTarget === 'ai_preview') {
      previewActionHint = 'append';
    }
    const baseContent = submittedInput.trim() || (!qaOnly && attachmentMeta.length ? 'Shared attachments for analysis.' : '');
    const expectedChange = qaOnly ? undefined : classifyExpectedChange(baseContent);
      const controlPayload = buildAssistantControlPayload(
        qaOnly ? 'auto' : taskHint,
        entryPoint,
        allowedIntents,
        focusContext,
        selectionPayload,
        {
          editTarget,
          previewActionHint,
          activePreviewId: enforcedActivePreviewId,
          priorStepCount: currentPreviewEntry?.displaySteps?.length ?? currentPreviewEntry?.steps?.length,
          expectedChange,
        },
      );
    const controlJson = JSON.stringify(controlPayload, null, 2);
    const sessionSummary = buildSessionSummary(caseName, caseDescription, activeSequence.length, previewMode, caseId, qaOnly);
    const scopedMessages = qaOnly
      ? messages.filter((message) => isMessageInCaseScope(message, caseId, caseName))
      : messages;
    const historySummary = usesCaseWorkspaceAgent ? '' : buildHistorySummary(scopedMessages);
    const attachmentSummary = summarizeSerializedAttachments(serializedAttachments);
    const priorUserTurns = scopedMessages.reduce((count, msg) => (msg.role === 'user' ? count + 1 : count), 0);
    const nextUserTurn = priorUserTurns + 1;
    const rawCaseSnapshot = usesCaseWorkspaceAgent
      ? ''
      : buildCaseContextSnapshot(activeSequence, caseName, caseDescription, caseId);
    const messageSteps = activeSequence.filter((step): step is MessageStep => step.type === 'message');
    const selectedReferences = selectionPayload?.items.flatMap<{ index: number; stepUid?: string }>((item) => item.kind === 'ie_trace' ? item.occurrences : [item]) ?? [];
    const selectedSteps = [...new Set(selectedReferences.map((item) => item.stepUid
      ? messageSteps.find((step) => step.id === item.stepUid)
      : messageSteps[item.index],
    ).filter((step): step is MessageStep => Boolean(step)))].slice(0, 12);
    if (selectionMessageStep) {
      const index = selectedSteps.findIndex(step => step.id === selectionMessageStep.id);
      if (index >= 0) selectedSteps[index] = selectionMessageStep;
    }
    const selectedTruthSnapshot = usesCaseWorkspaceAgent
      ? ''
      : selectedSteps.length
        ? buildCaseContextSnapshot(selectedSteps, '', '', undefined, activeSequence)
        : '';
    const selectedIeTruthSnapshot = usesCaseWorkspaceAgent
      ? ''
      : buildSelectedTruthContext(selectionPayload, activeSequence, selectionMessageStep);
    const focusIeSnapshot = usesCaseWorkspaceAgent
      ? ''
      : [selectedIeTruthSnapshot, focusContext.ieDetailsText, selectedTruthSnapshot].filter(Boolean).join('\n');
    const rawPreviewSnapshot = qaOnly
      ? ''
      : buildPreviewSnapshot(previewMode, previewMode === 'ai' ? currentPreviewEntry : null, activeSequence);
    const budgeted = applyContextBudget([
      { key: 'focusSummary', text: usesCaseWorkspaceAgent ? buildCodexFocusHint(selectionPayload) : focusContext.summaryText, priority: 1 },
      { key: 'focusIE', text: focusIeSnapshot, priority: 2 },
      { key: 'caseContext', text: rawCaseSnapshot, priority: 3 },
      { key: 'previewContext', text: rawPreviewSnapshot, priority: 4 },
      { key: 'history', text: historySummary, priority: 5 },
    ], qaOnly || serverChatProvider === 'codex' ? CODEX_CONTEXT_JSON_CHAR_BUDGET : CONTEXT_CHAR_BUDGET);
    const contextSnapshot = budgeted.caseContext ?? '';
    const previewSnapshot = budgeted.previewContext ?? '';

    const userMessage: ChatMessage = {
      id: `user-${Date.now()}`,
      role: 'user',
      content: baseContent,
      timestamp: Date.now(),
      conversationId,
      contextSnapshot,
      previewSnapshot,
      controlJson,
      sessionSummary,
      historySummary: budgeted.history,
      focusSummary: budgeted.focusSummary,
      focusIE: budgeted.focusIE,
      attachments: attachmentMeta.length ? attachmentMeta : undefined,
      attachmentSummary,
      sequenceNumber: nextUserTurn,
      data: { taskHint: qaOnly ? 'auto' : taskHint },
    };
    cacheMessageSnapshot(userMessage);
    const history = [...messages, userMessage];
    setMessages(history);
    setInput('');
    if (pendingAttachments.length) {
      setPendingAttachments([]);
      setAttachmentError(null);
    }
    if (selectionPayload && selectionPayload === pendingSelection && onClearPendingSelection) {
      onClearPendingSelection();
    }
    persistChatMessageRemote(userMessage);
    const userTurnFallback = history.reduce((count, msg) => (msg.role === 'user' ? count + 1 : count), 0);
    const previewContext: PreviewFlowContext = {
      sourceMessageId: userMessage.id,
      sourceMessageIndex: userMessage.sequenceNumber ?? userTurnFallback,
      source: inferPreviewSource(attachmentSummary),
      attachments: attachmentSummary,
      targetPreviewId:
        selectionPayload?.previewId ?? (previewMode === 'ai' ? currentPreviewEntry?.id ?? null : null),
      previewModeAtSend: previewMode,
    };
    const structuredContext: StructuredContextSnapshot = {
      control: controlPayload,
      sessionSummary,
      historySummary: budgeted.history,
      focusSummary: budgeted.focusSummary,
      focusIE: budgeted.focusIE,
    };
    if (contextSnapshot.trim()) {
      structuredContext.caseContext = contextSnapshot;
    }
    if (previewSnapshot.trim()) {
      structuredContext.previewContext = previewSnapshot;
    }
    await requestAssistantReply(history, serializedAttachments, selectionPayload, previewContext, structuredContext);
  };

const buildUserPayload = (message: ChatMessage, includeFlowSnapshot = true): string => {
  const segments: string[] = [message.content];
  const hasStructuredContext = Boolean(
    message.controlJson || message.sessionSummary || message.historySummary || message.focusSummary || message.focusIE,
  );
  if (hasStructuredContext && message.controlJson) {
    segments.push(wrapContextBlock('CONTROL', message.controlJson));
  } else if (!hasStructuredContext) {
    const taskHintValue = (message.data as { taskHint?: TaskHint } | undefined)?.taskHint;
    const hintInstruction = taskHintValue && taskHintValue !== 'auto' ? describeTaskHint(taskHintValue) : null;
    if (hintInstruction) {
      segments.push(wrapContextBlock('TASK_HINT', hintInstruction));
    }
  }
  if (message.sessionSummary) {
    segments.push(wrapContextBlock('SESSION_CONTEXT', message.sessionSummary));
  }
  if (includeFlowSnapshot) {
    const caseBlock = wrapContextBlock('CASE_CONTEXT', message.contextSnapshot);
    if (caseBlock) segments.push(caseBlock);
    const previewBlock = wrapContextBlock('AI_PREVIEW_CONTEXT', message.previewSnapshot);
    if (previewBlock) segments.push(previewBlock);
  }
  if (message.focusSummary) {
    segments.push(wrapContextBlock('FOCUS_STEPS', message.focusSummary));
  }
  if (message.focusIE) {
    segments.push(wrapContextBlock('FOCUS_IE', message.focusIE));
  }
  if (message.historySummary) {
    segments.push(wrapContextBlock('HISTORY', message.historySummary));
  }
  return segments.filter(Boolean).join('\n\n');
};

const parseControlSnapshot = (raw?: string): AssistantRequestControl | null => {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      return parsed as AssistantRequestControl;
    }
  } catch (err) {
    console.warn('Failed to parse control snapshot', err);
  }
  return null;
};

const buildStructuredContextFromMessage = (message?: ChatMessage | null): StructuredContextSnapshot | null => {
  if (!message) return null;
  const parsedControl = parseControlSnapshot(message.controlJson);
  if (!parsedControl) return null;
  return {
    control: parsedControl,
    sessionSummary: message.sessionSummary || '',
    historySummary: message.historySummary,
    focusSummary: message.focusSummary,
    focusIE: message.focusIE,
    caseContext: message.contextSnapshot,
    previewContext: message.previewSnapshot,
  };
};

const findLatestUserContextCarrier = (
  history: ChatMessage[],
): { template: ChatMessage | null; structured: StructuredContextSnapshot | null } => {
  for (let idx = history.length - 1; idx >= 0; idx -= 1) {
    const candidate = history[idx];
    if (candidate.role !== 'user') continue;
    const structured = buildStructuredContextFromMessage(candidate);
    if (structured) {
      return { template: candidate, structured };
    }
  }
  return { template: null, structured: null };
};

  const handleAttachmentButton = () => {
    if (isLoading || isReadOnly) return;
    fileInputRef.current?.click();
  };

  const addFilesToPending = (files: File[]) => {
    if (qaOnly || isReadOnly) return;
    if (!files.length) return;
    setAttachmentError(null);
    setPendingAttachments((prev) => {
      const next = [...prev];
      for (const file of files) {
        if (next.length >= MAX_ATTACHMENTS) {
          setAttachmentError(`You can upload up to ${MAX_ATTACHMENTS} attachments at a time.`);
          break;
        }
        if (file.size > MAX_ATTACHMENT_BYTES) {
          const limitMb = Math.floor(MAX_ATTACHMENT_BYTES / (1024 * 1024));
          setAttachmentError(`Attachment ${file.name} exceeds the ${limitMb} MB limit.`);
          continue;
        }
        const kind = detectAttachmentKindFromFile(file);
        if (kind === 'other') {
          setAttachmentError('Only PNG/JPG/JPEG/BMP images are supported.');
          continue;
        }
        next.push({
          id: crypto.randomUUID?.() ?? `att-${Date.now()}-${Math.random().toString(36).slice(2)}`,
          file,
          kind,
        });
      }
      return next.slice(0, MAX_ATTACHMENTS);
    });
  };

  const handleAttachmentChange = (event: ChangeEvent<HTMLInputElement>) => {
    if (qaOnly || isReadOnly) return;
    const files = Array.from(event.target.files ?? []);
    event.target.value = '';
    addFilesToPending(files);
  };

  const removeAttachment = (id: string) => {
    if (qaOnly || isReadOnly) return;
    setPendingAttachments((prev) => prev.filter((att) => att.id !== id));
    setAttachmentError(null);
  };

  const handleDragEnter = (event: DragEvent<HTMLDivElement>) => {
    if (qaOnly || isReadOnly) return;
    event.preventDefault();
    dragCounter.current += 1;
    if (event.dataTransfer?.items?.length) {
      setIsDragActive(true);
    }
  };

  const handleDragLeave = (event: DragEvent<HTMLDivElement>) => {
    if (qaOnly || isReadOnly) return;
    event.preventDefault();
    dragCounter.current = Math.max(0, dragCounter.current - 1);
    if (dragCounter.current === 0) {
      setIsDragActive(false);
    }
  };

  const handleDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (qaOnly || isReadOnly) return;
    event.preventDefault();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = 'copy';
    }
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    if (qaOnly || isReadOnly) return;
    event.preventDefault();
    dragCounter.current = 0;
    setIsDragActive(false);
    const files = Array.from(event.dataTransfer?.files || []);
    if (files.length) {
      addFilesToPending(files);
    }
  };

  const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    if (qaOnly || isReadOnly) return;
    const items = Array.from(event.clipboardData?.items || []);
    const files: File[] = [];
    for (const item of items) {
      if (item.kind === 'file') {
        const file = item.getAsFile();
        if (file) files.push(file);
      }
    }
    if (files.length) {
      event.preventDefault();
      addFilesToPending(files);
    }
  };

  const serializePendingAttachments = async (): Promise<{ payload: SerializedAttachment[]; meta: ChatAttachment[] }> => {
    if (!pendingAttachments.length) {
      return { payload: [], meta: [] };
    }
    const payload: SerializedAttachment[] = [];
    for (const attachment of pendingAttachments) {
      const base64 = await readFileAsBase64(attachment.file);
      const commaIndex = base64.indexOf(',');
      const data = commaIndex >= 0 ? base64.slice(commaIndex + 1) : base64;
      payload.push({
        id: attachment.id,
        name: attachment.file.name,
        kind: attachment.kind,
        contentType: attachment.file.type,
        size: attachment.file.size,
        data,
      });
    }
    const meta: ChatAttachment[] = payload.map((item) => ({
      id: item.id,
      name: item.name,
      kind: item.kind,
      size: item.size,
    }));
    return { payload, meta };
  };

  const handleClearChat = async () => {
    if (isLoading || isClearing || isReadOnly) return;
    const clearingScope = currentHistoryScopeRef.current;
    const confirmed = await confirm({
      title: 'Clear this conversation?',
      description: 'This will remove the current chat history from this case.',
      confirmText: 'Clear',
      cancelText: 'Cancel',
      tone: 'danger',
    });
    if (!confirmed || !isCurrentSession() || currentHistoryScopeRef.current !== clearingScope) return;
    setIsClearing(true);
    setClearError(null);
    try {
      if (persistQueueHandle.clearConversation) {
        await persistQueueHandle.clearConversation(conversationId, clearChatHistoryRemote);
      } else {
        await clearChatHistoryRemote();
      }
      if (!isCurrentSession() || currentHistoryScopeRef.current !== clearingScope) return;
      clearStoredChatSession(conversationId);
      captureContinuation.current = null;
      const welcome = createWelcomeMessage(conversationId);
      messagesRef.current = [welcome];
      for (const [id, message] of messageRegistryRef.current) {
        if (message.conversationId === conversationId) messageRegistryRef.current.delete(id);
      }
      setMessages([welcome]);
      cacheMessageSnapshot(welcome);
      setLastIntent(null);
      setInput('');
      setPendingAttachments([]);
      setAttachmentError(null);
      onExplanationsUpdate?.([]);
    } catch (error) {
      if (isCurrentSession() && currentHistoryScopeRef.current === clearingScope) {
        setClearError(`Could not clear conversation: ${error instanceof Error ? error.message : 'Please try again.'}`);
      }
    } finally {
      if (isCurrentSession() && currentHistoryScopeRef.current === clearingScope) setIsClearing(false);
    }
  };

type StructuredContextSnapshot = {
  control: AssistantRequestControl;
  sessionSummary: string;
  historySummary?: string;
  focusSummary?: string;
  focusIE?: string;
  caseContext?: string;
  previewContext?: string;
};

  const requestAssistantReply = async (
    history: ChatMessage[],
    attachmentsPayload?: SerializedAttachment[],
    selectionPayload?: PreviewSelection | undefined,
    previewContext?: PreviewFlowContext,
    structuredContext?: StructuredContextSnapshot,
  ) => {
    if (!isCurrentSession()) return;
    const controller = new AbortController();
    lifecycle.controllers.add(controller);
    const responseSeed = Date.now();
    const codexCaseChat = usesCaseWorkspaceAgent;
    const assistantId = `assistant-${responseSeed}`;
    const referenceSteps = previewMode === 'ai' ? previewStepsForLinks : workspaceMessageStepsForLinks;
    const messageReferenceOccurrences = new Map<string, Set<string>>();
    referenceSteps.forEach(step => {
      if (!step.id) return;
      const identities = [step.id, 'messageId' in step ? step.messageId : undefined,
        'truthReferenceId' in step ? step.truthReferenceId : undefined];
      identities.filter((id): id is string => typeof id === 'string' && Boolean(id)).forEach(id => {
        const occurrences = messageReferenceOccurrences.get(id) ?? new Set<string>();
        occurrences.add(step.id);
        messageReferenceOccurrences.set(id, occurrences);
      });
    });
    const flowReferenceMessageIds = Object.fromEntries(
      [...messageReferenceOccurrences.entries()]
        .filter(([, occurrences]) => occurrences.size === 1)
        .map(([identity, occurrences]) => [identity, [...occurrences][0]]),
    );
    const assistantMessage: ChatMessage = {
      id: assistantId,
      role: 'assistant',
      content: '',
      timestamp: responseSeed,
      conversationId,
      sessionSummary: structuredContext?.sessionSummary ?? history.at(-1)?.sessionSummary,
      contextSnapshot: history.at(-1)?.contextSnapshot,
      data: {
        isStreaming: true,
        ...(qaOnly ? { agentRun: { revision: '', queries: [], activities: [] } } : {}),
        flowReferenceStepIds: referenceSteps
          .map(step => step.id)
          .filter((id): id is string => Boolean(id)),
        flowReferenceMessageIds,
        ...(selectionPayload ? { questionSelection: selectionPayload } : {}),
      },
    };
    setMessages((prev) => [...prev, assistantMessage]);
    cacheMessageSnapshot(assistantMessage);
    setIsLoading(true);
    try {
      if (previewContext) {
        previewContextRef.current.set(assistantId, previewContext);
      }
      if (serverChatProvider === 'codex' && attachmentsPayload?.length) {
        throw new Error('Image attachments are not available in server Codex chat yet.');
      }
      // Read-only Q&A carries its selected flow context in the message payload; the server creates its own index entry.
      const supportAuthToken = qaOnly || serverChatProvider === 'codex' ? null : await ensureSupportToken();
      if (!isCurrentSession()) return;
      if (pendingStoredSettings && serverChatProvider !== 'codex') throw new Error('Re-enter your custom API key in API Settings before sending.');
      if (!qaOnly && serverChatProvider !== 'codex' && !supportAuthToken) {
        throw new Error('AI support is not available. Please try again later.');
      }
      const requestHistory = qaOnly
        ? history.filter((message) => isMessageInCaseScope(message, caseId, caseName))
        : history;
      const latestUserMessage = [...requestHistory].reverse().find((message) => message.role === 'user');
      const payloadHistory = (codexCaseChat && latestUserMessage
        ? [latestUserMessage]
        : requestHistory
      ).map((msg) => {
        if (msg.role !== 'user') return { role: msg.role, content: msg.content };
        if (codexCaseChat) {
          const focusHint = buildCodexFocusHint(selectionPayload)
            || (structuredContext?.focusIE || structuredContext?.control.focus_ie_ids?.length
              ? `Selected IE context from this case: ${[...new Set([
                ...(structuredContext?.control.focus_ie_ids || []),
                ...(structuredContext?.focusIE ? [structuredContext.focusIE] : []),
              ])].join(', ')}. Inspect the matching captured evidence with case tools.`
              : '');
          return { role: msg.role, content: `${msg.content}${focusHint ? `\n\n${focusHint}` : ''}` };
        }
        return { role: msg.role, content: buildUserPayload(msg, !usesCaseWorkspaceAgent) };
      });
      const body: Record<string, unknown> = {
        messages: payloadHistory,
        stream: qaOnly ? true : serverChatProvider === 'codex' ? false : streamingEnabled,
      };
      if (supportAuthToken) body.supportToken = supportAuthToken;
      body.conversationId = conversationId;
      body.requestId = [...requestHistory].reverse().find(message => message.role === 'user')?.id ?? assistantId;
      body.responseMessageId = assistantId;
      body.responseTimestamp = responseSeed;
      if (qaOnly) body.chat_mode = 'read_only_qa';
      if (usesCaseWorkspaceAgent) {
        // Full data goes to the server workspace, never directly into the model prompt.
        // Keep occurrence IDs and order identical to the AI List / Swimlane.
        body.case_workspace = { caseId, title: caseName, description: caseDescription, steps: activeSequence };
      }
      if (!qaOnly && usingCustomSettings && serverChatProvider !== 'codex') {
        const overrides: Partial<ApiSettings> = { ...apiSettings };
        if (!overrides.key) {
          delete overrides.key;
        }
        body.settings = overrides;
      }
      if (attachmentsPayload?.length) {
        body.attachments = attachmentsPayload;
      }
      if (selectionPayload && !codexCaseChat) {
        body.focus_selection = selectionPayload;
        body.selection = selectionPayload;
      }
      if (structuredContext && !codexCaseChat) {
        body.control = structuredContext.control;
        if (structuredContext.sessionSummary) {
          body.session_summary = structuredContext.sessionSummary;
        }
        if (structuredContext.historySummary) {
          body.history_summary = structuredContext.historySummary;
        }
        if (structuredContext.focusSummary) {
          body.focus_summary = structuredContext.focusSummary;
        }
        if (structuredContext.focusIE) {
          body.focus_ie = structuredContext.focusIE;
        }
        if (structuredContext.caseContext && !usesCaseWorkspaceAgent) {
          body.case_context = structuredContext.caseContext;
        }
        if (structuredContext.previewContext) {
          body.preview_context = structuredContext.previewContext;
        }
      }
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (!token) {
        throw new Error('Sign in required.');
      }
      headers.Authorization = `Bearer ${token}`;
      const question = latestUserMessage?.content;
      const continuation = captureContinuation.current;
      const captureQuestion = serverChatProvider === 'upstream' && captureScope && captureScopeKey && question
        ? {
            ...captureScope,
            conversationId,
            question,
            ...(continuation?.scope === captureScopeKey ? { continuation: continuation.token } : {}),
          }
        : null;
      const response = await fetch('/api/ai/generate', {
        method: 'POST', headers, body: JSON.stringify(captureQuestion ? { capture_question: captureQuestion } : body),
        signal: controller.signal,
      });
      if (!isCurrentSession()) { await response.body?.cancel().catch(() => {}); return; }
      const contentType = response.headers.get('Content-Type')?.toLowerCase() ?? '';
      if (response.ok && contentType.includes('text/event-stream')) {
        await handleStreamResponse(response, assistantId, supportAuthToken || '');
        return;
      }
      if (!response.ok) {
        if (response.status === 401) {
          handleAuthExpired();
          throw new Error('Session expired. Please sign in again.');
        }
        if (!qaOnly && serverChatProvider !== 'codex') await fetchSupportToken();
        const friendly = await parseErrorResponse(response);
        throw new Error(`HTTP ${response.status}: ${friendly}`);
      }
      const data = await response.json();
      if (!isCurrentSession()) return;
      if (captureQuestion && captureScopeKey) {
        if (captureScopeRef.current !== captureScopeKey) {
          updateAssistantMessage(assistantId, 'The selected message changed. Ask again to use the current evidence.', { isStreaming: false });
          return;
        }
        if (typeof data.capture_continuation === 'string') {
          captureContinuation.current = { scope: captureScopeKey, token: data.capture_continuation };
        }
      }
      applyResultPayload(assistantId, data);
    } catch (error: unknown) {
      if (!isCurrentSession()) return;
      streamBufferRef.current.delete(assistantId);
      const errText = error instanceof Error ? error.message : String(error);
      updateAssistantMessage(assistantId, `Request failed: ${errText}`, { isStreaming: false });
      const fallbackConversationId =
        messageRegistryRef.current.get(assistantId)?.conversationId ?? conversationId;
      schedulePersistById(assistantId, fallbackConversationId);
    } finally {
      lifecycle.controllers.delete(controller);
      if (!isCurrentSession()) return;
      setIsLoading(false);
      previewContextRef.current.delete(assistantId);
      streamBufferRef.current.delete(assistantId);
      agentActivityRef.current.delete(assistantId);
    }
  };

  const updateAssistantMessage = (id: string, content: string, dataPatch?: Partial<ChatMessage['data']>) => {
    if (!isCurrentSession()) return;
    setMessages((prev) =>
      prev.map((msg) => {
        if (msg.id !== id) return msg;
        const nextData = dataPatch ? { ...(msg.data || {}), ...dataPatch } : msg.data;
        const nextMessage = { ...msg, content, data: nextData };
        cacheMessageSnapshot(nextMessage);
        return nextMessage;
      }),
    );
    if (!messagesRef.current.some((msg) => msg.id === id)) {
      const fallback = messageRegistryRef.current.get(id);
      const nextData = dataPatch ? { ...(fallback?.data || {}), ...dataPatch } : fallback?.data;
      const nextMessage: ChatMessage =
        fallback != null
          ? { ...fallback, content, data: nextData }
          : {
              id,
              role: 'assistant',
              content,
              timestamp: Date.now(),
              conversationId,
              data: nextData,
            };
      cacheMessageSnapshot(nextMessage);
    }
  };

  const updateAgentActivity = (assistantId: string, activity: AgentActivity) => {
    const source = messagesRef.current.find((message) => message.id === assistantId);
    const activities = agentActivityRef.current.get(assistantId) ?? source?.data?.agentRun?.activities ?? [];
    const index = activities.findIndex((entry) => entry.id === activity.id);
    const nextActivities = [...activities];
    if (index === -1) nextActivities.push(activity);
    else nextActivities[index] = activity;
    agentActivityRef.current.set(assistantId, nextActivities);
    updateAssistantMessage(assistantId, streamBufferRef.current.get(assistantId) ?? source?.content ?? '', {
      agentRun: {
        revision: source?.data?.agentRun?.revision ?? '',
        queries: source?.data?.agentRun?.queries ?? [],
        activities: nextActivities,
      },
    });
  };

  const applyResultPayload = (assistantId: string, payloadInput: unknown, fallbackText = '') => {
    if (!isCurrentSession()) return;
    if (!payloadInput || typeof payloadInput !== 'object') return;
    const payload = payloadInput as Record<string, unknown>;
    const nextSupportToken = payload.supportToken;
    if (typeof nextSupportToken === 'string' && nextSupportToken && nextSupportToken !== supportToken) {
      setSupportToken(nextSupportToken);
    }
    const idxEntry: SupportIdxEntry | undefined = (() => {
      const raw = (payload.idxEntry ?? payload.idx_entry) as unknown;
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
    })();
    const applyFullFlow = Array.isArray(payload.full_flow_steps) ? (payload.full_flow_steps as GeneratedStep[]) : [];
    const applyTestSteps = Array.isArray(payload.test_case_steps) ? (payload.test_case_steps as GeneratedStep[]) : [];
    const hasApplyFullFlow = applyFullFlow.length > 0;
    const applySteps: GeneratedStep[] = hasApplyFullFlow ? applyFullFlow : applyTestSteps;
    const previewFullFlow = Array.isArray(payload.preview_full_flow_steps)
      ? (payload.preview_full_flow_steps as GeneratedStep[])
      : [];
    const previewTestSteps = Array.isArray(payload.preview_test_case_steps)
      ? (payload.preview_test_case_steps as GeneratedStep[])
      : [];
    const hasPreviewFullFlow = previewFullFlow.length > 0;
    const hasPreviewTestSteps = previewTestSteps.length > 0;
    const displaySteps: GeneratedStep[] = hasPreviewFullFlow ? previewFullFlow : hasPreviewTestSteps ? previewTestSteps : applySteps;
    const hasAnySteps = displaySteps.length > 0;
    const hasFullFlowForPreview = hasPreviewFullFlow || hasApplyFullFlow;
    const hasDiagnostics = Array.isArray(payload.diagnostics) && payload.diagnostics.length > 0;
    const clarifyingSource =
      (Array.isArray(payload.clarifyingQuestions) && payload.clarifyingQuestions) ||
      (Array.isArray(payload.clarifying_questions) && payload.clarifying_questions) ||
      [];
    const clarificationList = normalizeClarifyingQuestionList(clarifyingSource);
    const hasClarifyingQuestions = clarificationList.length > 0;
    const hasClarificationOptions = Array.isArray(payload.clarificationOptions) && payload.clarificationOptions.length > 0;
    const hasClarifications = hasClarifyingQuestions || hasClarificationOptions;
    const hasIeSuggestions = Array.isArray(payload.ie_suggestions) && payload.ie_suggestions.length > 0;
    const rawIntent = typeof payload.intent === 'string' ? payload.intent : null;
    const resolvedIntent = inferAssistantIntent(rawIntent, hasAnySteps, hasDiagnostics, hasClarifications);
    setLastIntent(resolvedIntent);
    const metaRecord =
      payload.meta && typeof payload.meta === 'object' && !Array.isArray(payload.meta)
        ? (payload.meta as Record<string, unknown>)
        : null;
    let naturalLanguage = typeof payload.natural_language === 'string' ? payload.natural_language.trim() : '';
    if (!naturalLanguage && metaRecord) {
      const candidate =
        typeof metaRecord.natural_language === 'string'
          ? metaRecord.natural_language
          : typeof metaRecord.naturalLanguage === 'string'
            ? metaRecord.naturalLanguage
            : '';
      naturalLanguage = candidate.trim();
    }
    const notesText = typeof payload.notes === 'string' ? payload.notes : '';
    const dataPatch: ChatMessage['data'] = {
      ...(resolvedIntent ? { intent: resolvedIntent } : {}),
      ...(notesText ? { notes: notesText } : {}),
      ...(naturalLanguage ? { naturalLanguage } : {}),
    };
    if (applySteps.length) {
      dataPatch.test_case_steps = applySteps;
      dataPatch.full_flow_steps = hasApplyFullFlow ? applySteps : undefined;
    } else {
      dataPatch.test_case_steps = undefined;
      dataPatch.full_flow_steps = undefined;
    }
    if (hasDiagnostics) {
      dataPatch.diagnostics = payload.diagnostics as DiagnosticItem[];
    } else {
      dataPatch.diagnostics = undefined;
    }
    if (Array.isArray(payload.reference_flow)) {
      dataPatch.reference_flow = payload.reference_flow as GeneratedStep[];
    } else {
      dataPatch.reference_flow = undefined;
    }
    if (hasClarifications) {
      // Only surface quick replies for explicit options; free-form questions are shown in the transcript but not auto-sent.
      const optionList: ClarificationOption[] = Array.isArray(payload.clarificationOptions)
        ? (payload.clarificationOptions as unknown[])
            .map((opt): ClarificationOption => {
              if (!opt || typeof opt !== 'object') {
                return { id: '', label: '' };
              }
              const candidate = opt as { id?: unknown; label?: unknown };
              return {
                id: typeof candidate.id === 'string' ? candidate.id : '',
                label: typeof candidate.label === 'string' ? candidate.label : '',
              };
            })
            .filter((opt) => Boolean(opt.label))
        : [];
      dataPatch.clarificationOptions = optionList.length ? optionList : undefined;
    } else {
      dataPatch.clarificationOptions = undefined;
      }
    const agentRun = payload.agent_run as { revision?: unknown; queries?: unknown; activities?: unknown } | undefined;
    if (agentRun && typeof agentRun.revision === 'string' && Array.isArray(agentRun.queries)) {
      const sourceActivities = agentActivityRef.current.get(assistantId) ??
        messagesRef.current.find((message) => message.id === assistantId)?.data?.agentRun?.activities ?? [];
      dataPatch.agentRun = {
        revision: agentRun.revision,
        queries: agentRun.queries.filter((entry): entry is { tool: string; success: boolean; elapsed_ms: number } =>
          Boolean(entry && typeof entry.tool === 'string' && typeof entry.success === 'boolean' && typeof entry.elapsed_ms === 'number')),
        activities: Array.isArray(agentRun.activities)
          ? agentRun.activities.filter((entry): entry is AgentActivity => isAgentActivity(entry))
          : sourceActivities,
      };
      agentActivityRef.current.set(assistantId, dataPatch.agentRun.activities ?? []);
    }
    if (hasIeSuggestions) {
      dataPatch.ie_suggestions = payload.ie_suggestions as IESuggestion[];
    } else {
      dataPatch.ie_suggestions = undefined;
    }
    if (clarificationList.length) {
      dataPatch.clarifyingQuestions = clarificationList;
    } else {
      dataPatch.clarifyingQuestions = undefined;
    }
    if (Array.isArray(payload.followups)) {
      dataPatch.followups = payload.followups as FollowupAction[];
    } else {
      dataPatch.followups = undefined;
    }
    const explanationSource = Array.isArray(payload.explanations)
      ? (payload.explanations as unknown[])
      : Array.isArray((payload as Record<string, unknown>).explanation)
        ? (((payload as Record<string, unknown>).explanation as unknown[]) ?? [])
        : [];
    const sourceMessage = messagesRef.current.find((msg) => msg.id === assistantId);
    const agentExplanation = qaOnly && serverChatProvider === 'codex'
      ? buildAgentExplanation(
        assistantId,
        naturalLanguage || notesText || (typeof payload.content === 'string' ? payload.content : '') ||
          (typeof payload.response === 'string' ? payload.response : '') || fallbackText,
        sourceMessage?.data?.questionSelection,
      )
      : [];
    const explanationList: AIExplanation[] = explanationSource.length
      ? explanationSource as AIExplanation[]
      : agentExplanation;
    dataPatch.explanations = explanationList.length ? explanationList : undefined;
    onExplanationsUpdate?.(explanationList);
    let previewAction: PreviewAction | null = null;
    const metaCandidate = payload.meta;
    const nextMeta: Record<string, unknown> =
      metaCandidate && typeof metaCandidate === 'object' && !Array.isArray(metaCandidate)
        ? { ...(metaCandidate as Record<string, unknown>) }
        : {};
    nextMeta.hasDiagnostics = hasDiagnostics;
    nextMeta.hasClarifications = hasClarifications;
    nextMeta.hasClarifyingQuestions = hasClarifyingQuestions;
    nextMeta.hasIeSuggestions = hasIeSuggestions;
    if (Object.keys(nextMeta).length) {
      dataPatch.meta = nextMeta;
      dataPatch.intentMeta = nextMeta as AssistantIntentMeta;
    } else {
      dataPatch.meta = undefined;
      dataPatch.intentMeta = undefined;
    }
    const metaCoreIntents = Array.isArray(nextMeta.core_intents)
      ? (nextMeta.core_intents.filter((intent: unknown): intent is CoreIntent => isCoreIntent(intent)) as CoreIntent[])
      : undefined;
    const primaryCoreIntentValue =
      typeof nextMeta.primary_core_intent === 'string' && isCoreIntent(nextMeta.primary_core_intent)
        ? (nextMeta.primary_core_intent as CoreIntent)
        : undefined;
    const metaConfidence = typeof nextMeta.intent_confidence === 'number' ? nextMeta.intent_confidence : undefined;
    dataPatch.coreIntents = metaCoreIntents && metaCoreIntents.length ? metaCoreIntents : undefined;
    if (Object.prototype.hasOwnProperty.call(nextMeta, 'primary_core_intent')) {
      dataPatch.primaryCoreIntent = primaryCoreIntentValue ?? null;
    } else {
      dataPatch.primaryCoreIntent = undefined;
    }
    dataPatch.intentConfidence = metaConfidence;
    previewAction = normalizePreviewAction(nextMeta.preview_action);
    const streamText = fallbackText || streamBufferRef.current.get(assistantId) || '';
    streamBufferRef.current.delete(assistantId);
    const primaryText =
      (naturalLanguage && naturalLanguage.trim()) ||
      (typeof payload.notes === 'string' && payload.notes.trim() ? payload.notes.trim() : '') ||
      (typeof payload.content === 'string' && payload.content.trim() ? payload.content : '') ||
      (typeof payload.response === 'string' && payload.response.trim() ? payload.response : '') ||
      streamText ||
      'AI response ready.';
    let persistableMessage: ChatMessage | null = null;
    if (sourceMessage) {
      const mergedData = { ...(sourceMessage.data || {}), ...dataPatch, isStreaming: false };
      persistableMessage = { ...sourceMessage, content: primaryText, data: mergedData };
    }
    updateAssistantMessage(assistantId, primaryText, { ...dataPatch, isStreaming: false });
    const previewContext = previewContextRef.current.get(assistantId);

    if (!qaOnly && previewAction === 'clear' && typeof onClearPreview === 'function') {
      onClearPreview();
    }

    const metaBasePreviewId =
      typeof nextMeta.base_preview_id === 'string'
        ? nextMeta.base_preview_id
        : typeof nextMeta.basePreviewId === 'string'
          ? nextMeta.basePreviewId
          : undefined;
    const targetPreviewId = previewContext?.targetPreviewId ?? metaBasePreviewId ?? null;
    // Prefer replace semantics when a full flow is provided.
    if (hasFullFlowForPreview && (!previewAction || previewAction === 'append')) {
      previewAction = 'replace';
      if (nextMeta) {
        nextMeta.preview_action = 'replace';
      }
    }
    // Require explicit preview_action only when no full flow is provided.
    const missingAction = !qaOnly && hasAnySteps && !previewAction && !hasFullFlowForPreview;
    const previewEntryId =
      targetPreviewId && (previewAction === 'append' || previewAction === 'replace') ? targetPreviewId : assistantId;
    const shouldApplyPreview = !qaOnly && hasAnySteps && previewAction !== 'keep' && previewAction !== 'clear' && !missingAction;
    if (shouldApplyPreview) {
      dataPatch.previewId = previewEntryId;
      if (persistableMessage) {
        persistableMessage = {
          ...persistableMessage,
          data: {
            ...(persistableMessage.data || {}),
            previewId: previewEntryId,
          },
        };
      }
      updateAssistantMessage(assistantId, primaryText, { ...dataPatch, isStreaming: false });
    }
    if (!qaOnly && missingAction) {
      setNeedsPreviewActionChoice(true);
      updateAssistantMessage(
        assistantId,
        `${primaryText}\n\n❗ AI did not specify preview_action. Please clarify whether to append or replace (or say keep).`,
        { ...dataPatch, isStreaming: false },
      );
    } else {
      setNeedsPreviewActionChoice(false);
    }
    // Guard: when editing an AI draft we expect a complete flow (full_flow_steps).
    const editingDraft = (previewMode === 'ai' && currentPreviewEntry) || Boolean(targetPreviewId);
    const partialDraftEdit = editingDraft && !hasFullFlowForPreview;
    const currentDraftVisibleSteps =
      currentPreviewEntry?.displaySteps && currentPreviewEntry.displaySteps.length
        ? currentPreviewEntry.displaySteps
        : currentPreviewEntry?.steps || [];
    const suspiciousAppend =
      editingDraft &&
      previewAction === 'append' &&
      !hasFullFlowForPreview &&
      currentDraftVisibleSteps.length > displaySteps.length;
    if (partialDraftEdit) {
      updateAssistantMessage(
        assistantId,
        `${primaryText}\n\n⚠️ I need a complete flow when editing this draft. Please return the full flow_steps instead of a partial patch.`,
        { ...dataPatch, isStreaming: false },
      );
      return;
    }
    if (suspiciousAppend) {
      updateAssistantMessage(
        assistantId,
        `${primaryText}\n\n⚠️ Append request returned fewer steps than the current draft, so the update was skipped. Please resend a complete flow including existing steps and the new additions.`,
        { ...dataPatch, isStreaming: false },
      );
      return;
    }
    if (shouldApplyPreview && onPreviewFlow) {
      const deriveTitle = (): string => {
        const metaTitle = nextMeta.title;
        if (typeof metaTitle === 'string' && metaTitle.trim()) return metaTitle.trim();
        const summarySource = naturalLanguage || notesText;
        if (summarySource) {
          const firstLine = summarySource
            .split('\n')
            .map((line: string) => line.trim())
            .find((line: string) => Boolean(line));
          if (firstLine) return firstLine.slice(0, 80);
        }
        if (rawIntent === 'troubleshooting') return 'Troubleshooting Insights';
        if (rawIntent === 'case_generation') return 'AI Flow Draft';
        const firstStep = displaySteps?.[0];
        if (firstStep?.label) return firstStep.label;
        return 'AI Flow Preview';
      };
      onPreviewFlow({
        id: previewEntryId,
        title: deriveTitle(),
        steps: applySteps,
        displaySteps,
        createdAt: new Date().toISOString(),
        ...(typeof nextSupportToken === 'string' && nextSupportToken.trim()
          ? { supportToken: nextSupportToken.trim() }
          : {}),
        ...(idxEntry ? { idxEntry } : {}),
        intent: mapPreviewIntent(resolvedIntent ?? rawIntent),
        featureTags: buildFeatureTags({
          steps: hasAnySteps,
          diagnostics: hasDiagnostics,
          clarifications: hasClarifications,
          ieSuggestions: hasIeSuggestions,
        }),
        notes: naturalLanguage || notesText || undefined,
        naturalLanguage: naturalLanguage || undefined,
        source: previewContext?.source ?? 'chat',
        sourceMessageId: previewContext?.sourceMessageId,
        sourceMessageIndex: previewContext?.sourceMessageIndex,
        attachments: previewContext?.attachments,
        diagnostics: dataPatch.diagnostics,
        ieSuggestions: dataPatch.ie_suggestions,
        clarificationOptions: dataPatch.clarificationOptions,
        clarifyingQuestions: clarificationList,
        followups: dataPatch.followups,
        meta: dataPatch.meta,
        previewAction,
        basePreviewId: targetPreviewId ?? metaBasePreviewId ?? null,
      });
    }
    previewContextRef.current.delete(assistantId);
    if (persistableMessage) {
      persistChatMessageRemote(persistableMessage);
    } else {
      schedulePersistById(assistantId, conversationId);
    }
  };

  const handleStreamResponse = async (response: Response, assistantId: string, initialToken: string) => {
    const body = response.body;
    if (!body) {
      const fallback = await response.text();
      throw new Error(fallback || 'Streaming response missing body');
    }
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let activeToken = initialToken;
    let receivedResult = false;
    let streamErrored = false;
    let shouldCancel = false;
    abortStreamRef.current = () => { shouldCancel = true; };

    const processEvent = (event: SSEEvent) => {
      if (!isCurrentSession()) return false;
      if (!event.data) return true;
      let payload: unknown;
      try {
        payload = JSON.parse(event.data) as unknown;
      } catch {
        payload = { text: event.data };
      }
      const payloadRecord =
        payload && typeof payload === 'object' && !Array.isArray(payload) ? (payload as Record<string, unknown>) : null;
      const name = event.event || 'message';
      if (name === 'activity') {
        if (isAgentActivity(payloadRecord)) {
          updateAgentActivity(assistantId, payloadRecord);
        }
        return true;
      }
      if (name === 'response') {
        const responseText = typeof payloadRecord?.text === 'string' ? payloadRecord.text : '';
        if (responseText) {
          streamBufferRef.current.set(assistantId, responseText);
          updateAssistantMessage(assistantId, responseText, { isStreaming: true });
        }
        return true;
      }
      if (name === 'token' || name === 'message') {
        const delta = typeof payloadRecord?.text === 'string' ? payloadRecord.text : '';
        if (delta) {
          const prev = streamBufferRef.current.get(assistantId) ?? '';
          streamBufferRef.current.set(assistantId, prev + delta);
        }
        return true;
      }
      if (name === 'result') {
        const nextToken = typeof payloadRecord?.supportToken === 'string' ? payloadRecord.supportToken : null;
        if (nextToken && nextToken !== activeToken) {
          setSupportToken(nextToken);
          activeToken = nextToken;
        }
        const bufferedText = streamBufferRef.current.get(assistantId);
        applyResultPayload(assistantId, payloadRecord ?? payload, bufferedText);
        streamBufferRef.current.delete(assistantId);
        receivedResult = true;
        return false;
      }
      if (name === 'error') {
        const message = typeof payloadRecord?.message === 'string' ? payloadRecord.message : 'Streaming error';
        const bufferedText = streamBufferRef.current.get(assistantId) ?? '';
        streamBufferRef.current.delete(assistantId);
        updateAssistantMessage(assistantId, `Request failed: ${message}\n${bufferedText}`, { isStreaming: false });
        const fallbackConversationId =
          messageRegistryRef.current.get(assistantId)?.conversationId ?? conversationId;
        schedulePersistById(assistantId, fallbackConversationId);
        streamErrored = true;
        return false;
      }
      return true;
    };

    try {
      while (!shouldCancel && isCurrentSession()) {
        const { value, done } = await reader.read();
        if (!isCurrentSession()) { await reader.cancel().catch(() => {}); return; }
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const parsed = consumeSSEBuffer(buffer);
        buffer = parsed.buffer;
        for (const evt of parsed.events) {
          if (!processEvent(evt)) {
            shouldCancel = true;
            break;
          }
        }
      }
      buffer += decoder.decode();
      if (shouldCancel) {
        await reader.cancel().catch(() => {});
      } else if (buffer.trim()) {
        const parsed = consumeSSEBuffer(buffer + '\n\n');
        buffer = parsed.buffer;
        for (const evt of parsed.events) {
          processEvent(evt);
        }
      }
      if (!receivedResult && !streamErrored) {
        throw new Error('Stream ended before delivering a result');
      }
    } finally {
      reader.releaseLock();
    }
  };

  const handleClarificationChoice = (messageId: string, option: ClarificationOption) => {
    if (isLoading || isClearing || isReadOnly || messages.some(msg => msg.data?.clarificationReplyTo === messageId)) return;
    const question = findClarificationQuestion(messages, messageId);
    if (!question) return;
    const clarificationText = `Clarification choice: ${option.id} (${option.label})`;
    const inferredHint = inferPreviewActionHintFromText(`${option.id} ${option.label}`);
    if (inferredHint) {
      previewActionHintOverrideRef.current = inferredHint;
    }
    const { template: latestContextMessage, structured: latestStructuredContext } = { template: question, structured: buildStructuredContextFromMessage(question) };
    const userMessage: ChatMessage = {
      id: `user-${Date.now()}`,
      role: 'user',
      content: clarificationText,
      timestamp: Date.now(),
      conversationId,
      controlJson: latestContextMessage?.controlJson,
      sessionSummary: latestContextMessage?.sessionSummary,
      historySummary: latestContextMessage?.historySummary,
      focusSummary: latestContextMessage?.focusSummary,
      focusIE: latestContextMessage?.focusIE,
      contextSnapshot: latestContextMessage?.contextSnapshot,
      previewSnapshot: latestContextMessage?.previewSnapshot,
      data: { taskHint },
    };
    userMessage.data = { ...userMessage.data, clarificationReplyTo: messageId, clarificationChoiceId: option.id };
    const nextHistory = [...messages, userMessage];
    setMessages(nextHistory);
    cacheMessageSnapshot(userMessage);
    persistChatMessageRemote(userMessage);
    requestAssistantReply(nextHistory, undefined, undefined, undefined, latestStructuredContext ?? undefined);
  };

  const handleFollowupAction = (actionItem: FollowupAction) => {
    if (isLoading) return;
    const parts = [`Follow-up action: ${actionItem.label}`];
    if (actionItem.description) {
      parts.push(actionItem.description);
    }
    if (actionItem.action) {
      parts.push(`Suggested action: ${actionItem.action}`);
    }
    const followupText = parts.join(' | ');
    const { template: latestContextMessage, structured: latestStructuredContext } = findLatestUserContextCarrier(messages);
    const userMessage: ChatMessage = {
      id: `user-${Date.now()}`,
      role: 'user',
      content: followupText,
      timestamp: Date.now(),
      conversationId,
      data: { taskHint },
      controlJson: latestContextMessage?.controlJson,
      sessionSummary: latestContextMessage?.sessionSummary,
      historySummary: latestContextMessage?.historySummary,
      focusSummary: latestContextMessage?.focusSummary,
      focusIE: latestContextMessage?.focusIE,
      contextSnapshot: latestContextMessage?.contextSnapshot,
      previewSnapshot: latestContextMessage?.previewSnapshot,
    };
    const nextHistory = [...messages, userMessage];
    setMessages(nextHistory);
    cacheMessageSnapshot(userMessage);
    persistChatMessageRemote(userMessage);
    requestAssistantReply(nextHistory, undefined, undefined, undefined, latestStructuredContext ?? undefined);
  };

  const handleOptimize = async (stepsFromMessage?: GeneratedStep[]) => {
    if (isLoading) return;
    setIsLoading(true);
    try {
      const workspaceItems = buildOptimizationItemsFromSequence(activeSequence);
      const fallbackItems = buildOptimizationItemsFromGenerated(stepsFromMessage);
      const usingWorkspace = workspaceItems.length > 0;
      const items = usingWorkspace ? workspaceItems : fallbackItems;
      if (!items.length) {
        throw new Error('No message steps available for optimization.');
      }
      const report = await requestOptimization({
        items,
        prompt: OPTIMIZE_PROMPT,
        useWorkspace: usingWorkspace,
      });
      if (!isCurrentSession()) return;
      if (usingWorkspace && onApplyOptimization && Array.isArray(report?.suggestions) && report.suggestions.length) {
        onApplyOptimization(report.suggestions);
      }
      const assistantMessage: ChatMessage = {
        id: `assistant-${Date.now()}`,
        role: 'assistant',
        content: formatOptimizationReport(report),
        timestamp: Date.now(),
        conversationId,
        data: { optimization_result: report },
      };
      setMessages((prev) => [...prev, assistantMessage]);
      cacheMessageSnapshot(assistantMessage);
      persistChatMessageRemote(assistantMessage);
    } catch (error: unknown) {
      if (!isCurrentSession()) return;
      const errText = error instanceof Error ? error.message : String(error);
      const assistantMessage: ChatMessage = {
        id: `assistant-${Date.now()}`,
        role: 'assistant',
        content: `Optimization failed: ${errText}`,
        timestamp: Date.now(),
        conversationId,
      };
      setMessages((prev) => [...prev, assistantMessage]);
      cacheMessageSnapshot(assistantMessage);
      persistChatMessageRemote(assistantMessage);
    } finally {
      if (isCurrentSession()) setIsLoading(false);
    }
  };

  const requestOptimization = async ({
    items,
    prompt,
    useWorkspace,
  }: {
    items: OptimizationRequestItem[];
    prompt: string;
    useWorkspace: boolean;
  }): Promise<OptimizationResult> => {
    const payload = {
      prompt,
      case_data: { items },
      use_workspace: useWorkspace,
    };
    if (!token) {
      throw new Error('Sign in required to optimize.');
    }
    const response = await fetch('/api/optimize', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(payload),
    });
    if (!response.ok) {
      const errText = await parseErrorResponse(response);
      throw new Error(`HTTP ${response.status}: ${errText}`);
    }
    const data: unknown = await response.json();
    if (data && typeof data === 'object' && !Array.isArray(data)) {
      const record = data as Record<string, unknown>;
      const nested = record.data;
      if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
        const nestedRecord = nested as Record<string, unknown>;
        if (nestedRecord.optimization_result && typeof nestedRecord.optimization_result === 'object') {
          return nestedRecord.optimization_result as OptimizationResult;
        }
      }
      if (record.optimization_result && typeof record.optimization_result === 'object') {
        return record.optimization_result as OptimizationResult;
      }
    }
    return data as OptimizationResult;
  };

  const openSettings = () => {
    const base =
      pendingStoredSettings ??
      (usingCustomSettings ? apiSettings : { ...serverDefaults, stream: streamingEnabled });
    setSettingsDraft({ ...base, stream: streamingEnabled });
    setUpstreamProbeResult(null);
    setUpstreamProbeError(null);
    setSettingsOpen(true);
  };

  const coalesceSettingsWithDefaults = useCallback(
    (draft: ApiSettings, defaults: ApiSettings): ApiSettings => {
      const url = (draft.url || '').trim();
      const model = (draft.model || '').trim();
      const key = (draft.key || '').trim();
      return {
        url: url || defaults.url,
        model: model || defaults.model,
        key,
        stream: typeof draft.stream === 'boolean' ? draft.stream : defaults.stream,
      };
    },
    [],
  );

  const runUpstreamProbe = async () => {
    if (upstreamProbeLoading) return;
    setUpstreamProbeLoading(true);
    setUpstreamProbeError(null);
    setUpstreamProbeResult(null);
    const controller = new AbortController();
    const timeoutId = window.setTimeout(() => controller.abort(), 15000);
    try {
      const normalized = coalesceSettingsWithDefaults(settingsDraft, serverDefaults);
      const settingsPayload: Record<string, string> = {};
      if (normalizeUrl(settingsDraft.url)) {
        settingsPayload.url = normalized.url;
      }
      if ((settingsDraft.model || '').trim()) {
        settingsPayload.model = normalized.model;
      }
      if (normalized.key) {
        settingsPayload.key = normalized.key;
      }
      if (!token) {
        throw new Error('Sign in required.');
      }
      const response = await fetch('/api/ai/upstream/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          settings: settingsPayload,
          probeStream: true,
          timeoutSecs: 10,
        }),
        signal: controller.signal,
      });
      if (!response.ok) {
        const errText = await parseErrorResponse(response);
        throw new Error(`HTTP ${response.status}: ${errText}`);
      }
      const payload: unknown = await response.json();
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        throw new Error('Unexpected response from upstream test endpoint.');
      }
      setUpstreamProbeResult(payload as UpstreamProbeResult);
    } catch (error: unknown) {
      const message =
        error instanceof DOMException && error.name === 'AbortError'
          ? 'Upstream test timed out.'
          : error instanceof Error
            ? error.message
            : String(error);
      setUpstreamProbeError(message);
    } finally {
      window.clearTimeout(timeoutId);
      setUpstreamProbeLoading(false);
    }
  };

  const saveSettings = () => {
    const normalized = coalesceSettingsWithDefaults(settingsDraft, serverDefaults);
    if (streamingEnabled !== normalized.stream || !streamPrefUserDefinedRef.current) {
      setStreamingEnabled(normalized.stream);
    }
    streamPrefUserDefinedRef.current = true;
    persistStreamPreference(normalized.stream);
    const wantsCustomOverrides =
      Boolean(normalized.key) ||
      (normalizeUrl(settingsDraft.url) && normalizeUrl(normalized.url) !== normalizeUrl(serverDefaults.url)) ||
      ((settingsDraft.model || '').trim() && (normalized.model || '').trim() !== (serverDefaults.model || '').trim());
    if (wantsCustomOverrides) {
      setApiSettings(normalized);
      setUsingCustomSettings(true);
      persistSettings(normalized, ownerId);
      setPendingStoredSettings(null);
    } else {
      clearSavedSettings(ownerId);
      const effectiveDefaults = { ...serverDefaults, stream: normalized.stream };
      setApiSettings(effectiveDefaults);
      setUsingCustomSettings(false);
      setPendingStoredSettings(null);
    }
    setSettingsOpen(false);
  };

  const resetSettings = () => {
    clearSavedSettings(ownerId);
    clearStreamPreference();
    streamPrefUserDefinedRef.current = false;
    const fallback = { ...serverDefaults };
    setApiSettings(fallback);
    setStreamingEnabled(serverDefaults.stream);
    setUsingCustomSettings(false);
    setPendingStoredSettings(null);
    setSettingsOpen(false);
  };

  const composerDisabled = isReadOnly || isLoading || isClearing || (qaOnly && activeSequence.length === 0);
  const streamingAssistant = qaOnly
    ? [...messages].reverse().find((message) => message.role === 'assistant' && message.data?.isStreaming)
    : undefined;
  const activeAgentActivity = streamingAssistant?.data?.agentRun?.activities
    ?.slice().reverse().find((activity) => activity.status === 'running');
  const codexStatusLabel = activeAgentActivity
    ? `${AGENT_TOOL_LABELS[activeAgentActivity.tool] || activeAgentActivity.tool}${activeAgentActivity.input_summary ? ` · ${activeAgentActivity.input_summary}` : ''}`
    : streamingAssistant?.data?.agentRun?.activities?.length
      ? 'Preparing response'
      : 'Starting Codex';
  const [headerMenuOpen, setHeaderMenuOpen] = useState(false);
  const headerMenuRef = useRef<HTMLDivElement>(null);
  const [taskHintMenuOpen, setTaskHintMenuOpen] = useState(false);
  const taskHintMenuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!headerMenuOpen) return;
    const handleClick = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (target && headerMenuRef.current?.contains(target)) return;
      setHeaderMenuOpen(false);
    };
    document.addEventListener('mousedown', handleClick);
    return () => document.removeEventListener('mousedown', handleClick);
  }, [headerMenuOpen]);

  useEffect(() => {
    if (!taskHintMenuOpen) return;
    const handleClick = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (target && taskHintMenuRef.current?.contains(target)) return;
      setTaskHintMenuOpen(false);
    };
    document.addEventListener('mousedown', handleClick);
    return () => document.removeEventListener('mousedown', handleClick);
  }, [taskHintMenuOpen]);

  return (
    <div className={clsx('flex h-full min-h-0 flex-col bg-white', qaOnly && 'ai-workspace w-full min-w-0')}>
      <div className="ai-chat-header flex items-start justify-between gap-3 border-b border-gray-100 px-4 py-2.5">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <p className={clsx('font-semibold text-gray-900', qaOnly ? 'text-[15px]' : 'text-sm')}>
              AI Assistant
            </p>
            {isLoading && (
              qaOnly ? (
                <div className="ai-codex-status" role="status" aria-live="polite">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  <span>{codexStatusLabel}</span>
                </div>
              ) : (
                <div className="flex items-center gap-1 rounded-full bg-blue-50/80 px-2 py-0.5 text-[11px] font-medium text-blue-600">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  Thinking...
                </div>
              )
            )}
          </div>
          {!qaOnly && <p className="mt-0.5 text-[11px] text-gray-500 truncate">
            {usingCustomSettings
              ? 'Custom upstream enabled'
              : serverHasKey === null
                ? 'Server default status unknown'
                : serverHasKey
                  ? serverDefaultMode === 'pool'
                    ? 'Server upstream pool'
                    : 'Server default AI'
                  : 'Server default not configured'}
            {activeConversation ? ` - ${activeConversation.title || 'New conversation'}` : ''}
          </p>}
        </div>
        <div className="flex items-center gap-1.5">
          {qaOnly && onOpenPreview && (
            <button
              type="button"
              onClick={onOpenPreview}
              className="inline-flex items-center gap-1.5 rounded-md border border-gray-200 bg-white px-2.5 py-1.5 text-xs font-medium text-gray-700 hover:bg-gray-50"
              title="Open the current case in Preview"
            >
              <Eye className="h-3.5 w-3.5" />
              Preview
            </button>
          )}
          {onShowConversationDrawer && (
            <button
              type="button"
              onClick={onShowConversationDrawer}
              className="inline-flex items-center justify-center rounded-md border border-gray-200 bg-white p-2 text-gray-700 hover:bg-gray-50"
              title="View conversations"
              aria-label="View conversations"
            >
              <MessageSquareText className="h-4 w-4" />
            </button>
          )}
          {(
            <div ref={headerMenuRef} className="relative">
              <button
                type="button"
                onClick={() => setHeaderMenuOpen((prev) => !prev)}
                className="inline-flex items-center justify-center rounded-md border border-gray-200 bg-white p-2 text-gray-700 hover:bg-gray-50"
                title="More"
                aria-label="Conversation options"
                aria-expanded={headerMenuOpen}
              >
                <Menu className="h-4 w-4" />
              </button>
              {headerMenuOpen && (
                <div className="absolute right-0 z-30 mt-2 w-56 overflow-hidden rounded-lg border border-gray-200 bg-white shadow-lg">
                  {!qaOnly && <button
                    type="button"
                    onClick={() => {
                      setHeaderMenuOpen(false);
                      openSettings();
                    }}
                    className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm text-gray-700 hover:bg-gray-50"
                  >
                    <SettingsIcon className="h-4 w-4 text-gray-500" />
                    API Settings
                  </button>}
                  {!qaOnly && <div className="px-3 py-2 text-[11px] text-gray-500">
                    Latest label: {renderIntentLabel(lastIntent) || 'Pending'}
                  </div>}
                  <button
                    type="button"
                    onClick={() => {
                      setHeaderMenuOpen(false);
                      handleClearChat();
                    }}
                    disabled={composerDisabled}
                    className={clsx(
                      'flex w-full items-center gap-2 px-3 py-2 text-left text-sm',
                      composerDisabled ? 'cursor-not-allowed text-gray-400' : 'text-red-600 hover:bg-red-50',
                    )}
                    title="Clear the current AI conversation"
                  >
                    <Trash2 className="h-4 w-4" />
                    Clear chat...
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
      <SimilarCaptureCases step={captureSelection} token={token} caseId={caseId} caseRevision={caseRevision} />
      {pendingStoredSettings && !qaOnly && serverChatProvider === 'upstream' && (
        <div className="flex items-center justify-between gap-3 border-b border-amber-100 bg-amber-50 px-4 py-2 text-xs text-amber-800">
          <span>
            Saved custom API settings require your key. Please re-enter it via API Settings before using custom mode.
          </span>
          <button
            type="button"
            onClick={openSettings}
            className="rounded border border-amber-300 bg-white/60 px-2 py-1 text-[11px] font-semibold text-amber-800 hover:bg-white"
          >
            Re-enter Key
          </button>
        </div>
      )}
      {clearError && <div role="alert" className="px-4 py-2 text-xs text-red-600">{clearError}</div>}
      {authNotice && (
        <div className="flex items-center justify-between gap-3 border-b border-amber-100 bg-amber-50 px-4 py-2 text-xs text-amber-800">
          <span>{authNotice}</span>
          <button
            type="button"
            onClick={() => setAuthNotice(null)}
            className="rounded border border-amber-300 bg-white/60 px-2 py-1 text-[11px] font-semibold text-amber-800 hover:bg-white"
          >
            Dismiss
          </button>
        </div>
      )}
      {tokenError && (
        <div className="border-b border-red-100 bg-red-50 px-4 py-2 text-xs text-red-700">
          {tokenError}
        </div>
      )}
      {showQueueBanner && (
        <div
          className={clsx(
            'flex items-center gap-3 border-b px-4 py-2 text-xs',
            queueHasError
              ? 'border-red-200 bg-red-50 text-red-700'
              : 'border-amber-200 bg-amber-50 text-amber-700',
          )}
        >
          <div className="flex-1">
            <span>
              {queueHasError
                ? `${queueState.error} messages failed to save. They will retry shortly.`
                : `Saving ${queuePendingCount} messages...`}
            </span>
            {queueHasError && queueState.lastError ? (
              <div className="mt-0.5 text-[11px] text-red-600/80">{queueState.lastError}</div>
            ) : null}
          </div>
          {queueHasError && (
            <button
              type="button"
              onClick={() => forceFlush()}
              className="rounded border border-red-300 bg-white/80 px-2 py-1 text-[11px] font-semibold text-red-700 hover:bg-white"
            >
              Retry now
            </button>
          )}
        </div>
      )}

      <div className="relative flex min-h-0 flex-1 flex-col">
        {qaOnly && (
          <div className="ai-case-context flex flex-wrap items-center justify-between gap-x-5 gap-y-1.5 border-b border-gray-100 bg-gray-50/50 px-5 py-2.5 text-[11px] text-gray-600">
            <div className="flex min-w-0 items-center gap-2">
              <span className={clsx('h-1.5 w-1.5 shrink-0 rounded-full', hasRenderableTruth ? 'bg-emerald-600' : 'bg-amber-500')} />
              <span className="truncate font-semibold text-gray-800">{caseName?.trim() || (caseId != null ? `Case #${caseId}` : 'No case open')}</span>
              {caseId != null && <span className="shrink-0 text-gray-400">#{caseId}</span>}
            </div>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 tabular-nums">
              <span><strong className="font-semibold text-gray-800">{activeSequence.length}</strong> flow steps</span>
              <span aria-label="Messages linked to Truth definitions" title="Messages linked to Truth definitions; operations are excluded from this count.">
                Truth <strong className="font-semibold text-gray-800">{truthLinkedMessageCount}/{workspaceMessageStepsForLinks.length}</strong> messages
              </span>
            </div>
          </div>
        )}
        <div
          ref={chatListRef}
          className={clsx(
            'custom-scrollbar min-h-0 flex-1 overflow-y-auto',
            qaOnly ? 'space-y-8 px-4 py-6 sm:px-6 lg:px-8' : 'space-y-6 p-4',
          )}
        >
          {qaOnly && isReadOnly && visibleTranscriptMessages.length === 0 && (
            <div role="status" className="flex min-h-full flex-col items-center justify-center gap-2 py-8 text-center">
              <LockKeyhole className="h-5 w-5 text-gray-300" aria-hidden="true" />
              <span className="text-xs font-medium text-gray-500">Sign in to ask AI</span>
            </div>
          )}
          {visibleTranscriptMessages.map((msg) => (
            <div
              key={msg.id}
              data-chat-id={msg.id}
              className={clsx(
                'rounded-lg px-1 py-1 transition',
                qaOnly && 'mx-auto w-full max-w-4xl',
                highlightedChatId === msg.id ? 'ring-2 ring-sky-400 bg-blue-50/60' : 'ring-0',
              )}
            >
              <div className={clsx('flex items-start gap-3 text-sm', msg.role === 'user' ? 'flex-row-reverse' : 'flex-row')}>
                <div
                  aria-hidden="true"
                  className={clsx(
                    'flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-full',
                    qaOnly && 'ai-message-avatar',
                    qaOnly
                      ? msg.role === 'assistant'
                        ? 'bg-emerald-50 text-emerald-800'
                        : 'bg-blue-50 text-blue-700'
                      : msg.role === 'assistant'
                        ? 'bg-blue-100 text-blue-600'
                        : 'bg-gray-200 text-gray-600',
                  )}
                >
                  {msg.role === 'assistant' ? (qaOnly ? <MessageCircleQuestion size={16} /> : <Sparkles size={16} />) : <User size={16} />}
                </div>
                <div
                  className={clsx(
                    'flex min-w-0 flex-col',
                    qaOnly
                      ? msg.role === 'user'
                        ? 'w-fit max-w-[85%] items-end'
                        : 'w-full items-start'
                      : 'max-w-[85%]',
                    msg.role === 'user' ? 'items-end' : 'items-start',
                  )}
                >
                  {qaOnly && (
                    <div className={clsx('mb-1 flex items-center gap-2 px-1 text-[11px]', msg.role === 'user' ? 'justify-end' : 'justify-start')}>
                        <span className="font-semibold text-gray-700">{msg.role === 'user' ? 'You' : qaOnly || serverChatProvider === 'codex' ? 'Codex' : 'Assistant'}</span>
                      <span aria-hidden="true" className="text-gray-300">·</span>
                      <time dateTime={new Date(msg.timestamp).toISOString()} className="tabular-nums text-gray-400">
                        {new Date(msg.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                      </time>
                    </div>
                  )}
                  <div
                    className={clsx(
                      'px-4 py-2.5',
                      qaOnly ? 'ai-message-body rounded-lg shadow-none' : 'rounded-2xl shadow-sm',
                      msg.role === 'user'
                        ? 'rounded-tr-sm bg-blue-600 text-white'
                        : qaOnly
                          ? 'ai-answer text-gray-800'
                          : 'rounded-tl-sm bg-gray-100 text-gray-800',
                    )}
                  >
                    {msg.role === 'assistant' ? (
                      <div className={clsx(
                        'prose prose-sm max-w-none dark:prose-invert prose-p:leading-relaxed prose-pre:p-0',
                        qaOnly && 'break-words prose-headings:text-gray-900 prose-strong:text-gray-900 prose-pre:max-w-full prose-pre:overflow-x-auto',
                      )}>
                        {msg.content?.trim() ? (
                          <>
                            <ReactMarkdown
                              remarkPlugins={REMARK_PLUGINS}
                              components={markdownComponents}
                              urlTransform={aiChatUrlTransform}
                            >
                              {linkifySpec(
                                linkifyFlowReferences(msg.content, {
                                  defaultMode: previewMode,
                                  knownMessageIds: knownMessageIdsForLinks,
                                  stepReferenceIds: msg.data?.flowReferenceStepIds ?? [],
                                  messageReferenceIds: msg.data?.flowReferenceMessageIds,
                                  bindMessageReferences: true,
                            }),
                          )}
                            </ReactMarkdown>
                            {msg.data?.isStreaming ? (
                              <div className="mt-2">
                                {qaOnly ? (
                                  <AgentActivityTimeline activities={msg.data.agentRun?.activities ?? []} />
                                ) : (
                                  <TypingIndicator ticker={tickerDisplayText} tickerOpacity={tickerOpacity} mode="tickerOnly" />
                                )}
                              </div>
                            ) : null}
                          </>
                        ) : msg.data?.isStreaming ? (
                          qaOnly ? (
                            <AgentActivityTimeline activities={msg.data.agentRun?.activities ?? []} />
                          ) : (
                            <TypingIndicator ticker={tickerDisplayText} tickerOpacity={tickerOpacity} mode="full" />
                          )
                        ) : (
                          <span className="text-xs text-gray-400">...</span>
                        )}
                    </div>
                    ) : (
                      <div className="whitespace-pre-wrap">{msg.content}</div>
                    )}
                    {msg.attachments?.length ? (
                      <div className="mt-3 flex flex-wrap gap-2 text-[11px]">
                        {msg.attachments.map((att) => (
                          <span
                            key={att.id}
                            className={clsx(
                              'inline-flex items-center gap-1 rounded-full border px-2 py-1',
                              msg.role === 'user'
                                ? 'border-white/40 bg-white/20 text-white'
                                : 'border-gray-200 bg-white text-gray-600',
                            )}
                          >
                            <Paperclip size={12} />
                            <span className="font-semibold">{att.name}</span>
                            <span className="opacity-70">{formatBytes(att.size)}</span>
                          </span>
                        ))}
                      </div>
                    ) : null}
                    {!msg.data?.isStreaming && msg.data?.agentRun &&
                      ((msg.data.agentRun.activities?.length ?? 0) > 0 || msg.data.agentRun.queries.length > 0) && (
                        <details className="mt-3 text-[11px] text-gray-500">
                          <summary className="flex w-fit cursor-pointer items-center gap-1.5 rounded py-1 hover:text-gray-800 focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500">
                            <Activity className="h-3.5 w-3.5" />
                            <span>Agent activity</span>
                          </summary>
                          {msg.data.agentRun.activities?.length ? (
                            <AgentActivityTimeline activities={msg.data.agentRun.activities} />
                          ) : (
                            <ol className="mt-1 space-y-1 border-l border-gray-200 pl-3">
                              {msg.data.agentRun.queries.map((query, index) => (
                                <li key={`${index}-${query.tool}`} className="flex items-center gap-2">
                                  <span>{AGENT_TOOL_LABELS[query.tool] || query.tool}</span>
                                  <span className={query.success ? 'text-gray-400' : 'text-amber-700'}>{query.success ? 'Completed' : 'Unavailable'}</span>
                                </li>
                              ))}
                            </ol>
                          )}
                        </details>
                      )}
                    {renderAssistantFeatureChips(msg)}

                {msg.data?.clarifyingQuestions && msg.data.clarifyingQuestions.length > 0 && (
                  <div className="mt-3 rounded-lg border border-amber-100 bg-amber-50 p-3 text-xs text-amber-900">
                    <div className="mb-2 flex items-center justify-between">
                      <p className="font-semibold text-amber-900">Clarifying questions</p>
                      <button
                        type="button"
                        onClick={() => handlePrefillClarificationAnswers(msg.data!.clarifyingQuestions!)}
                        className="inline-flex items-center gap-1 rounded-full border border-amber-200 bg-white/70 px-2 py-0.5 text-[10px] font-semibold text-amber-800 hover:bg-white"
                      >
                        Prefill all
                      </button>
                    </div>
                    <ul className="space-y-2">
                      {msg.data.clarifyingQuestions.map((question) => (
                        <li key={`${msg.id}-clarify-${question.id}`} className="rounded border border-amber-200 bg-white/60 p-2">
                          <div className="flex items-start justify-between gap-2">
                            <span className="flex-1 text-amber-900">{question.text}</span>
                            <button
                              type="button"
                              onClick={() => handleInsertClarifyingQuestion(question)}
                              className="shrink-0 rounded-full border border-amber-200 px-2 py-0.5 text-[10px] font-semibold text-amber-800 hover:bg-amber-50"
                              title="Insert this question and answer template into the composer"
                            >
                              Insert
                            </button>
                          </div>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {msg.data?.clarificationOptions && msg.data.clarificationOptions.length > 0 && (
                  <div className="mt-3 rounded-lg border border-blue-100 bg-blue-50 p-3 text-xs text-gray-700">
                    <p className="mb-2 font-semibold text-gray-800">Please select a target:</p>
                    <div className="flex flex-wrap gap-2">
                      {msg.data.clarificationOptions.map((opt) => (
                        <button
                          key={opt.id}
                          type="button"
                          disabled={isLoading || isReadOnly || messages.some(reply => reply.data?.clarificationReplyTo === msg.id)}
                          aria-pressed={messages.some(reply => reply.data?.clarificationReplyTo === msg.id && reply.data.clarificationChoiceId === opt.id)}
                          onClick={() => handleClarificationChoice(msg.id, opt)}
                          className="rounded-md border border-blue-200 bg-white px-3 py-1 font-medium text-blue-600 hover:bg-blue-50 disabled:cursor-default disabled:opacity-50 aria-pressed:border-blue-500 aria-pressed:bg-blue-100 aria-pressed:opacity-100"
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {!qaOnly && msg.data?.followups && msg.data.followups.length > 0 && (
                  <div className="mt-3 rounded-lg border border-purple-100 bg-purple-50 p-3 text-xs text-purple-900">
                    <p className="mb-2 font-semibold text-purple-900">AI suggested next steps</p>
                    <div className="space-y-2">
                      {msg.data.followups.map((action, idx) => (
                        <div
                          key={action.id || `${msg.id}-followup-${idx}`}
                          className="rounded-lg border border-purple-200 bg-white p-2"
                        >
                          <div className="flex items-center justify-between">
                            <span className="font-semibold">{action.label}</span>
                            {action.action && (
                              <span className="rounded-full bg-purple-50 px-2 py-0.5 text-[10px] font-semibold text-purple-700">
                                {action.action}
                              </span>
                            )}
                          </div>
                          {action.description && <p className="mt-1 text-[11px] text-purple-700">{action.description}</p>}
                      <div className="mt-2 flex justify-end">
                        <button
                          type="button"
                          onClick={() => handleFollowupAction(action)}
                          className="inline-flex items-center gap-1 rounded border border-purple-200 px-2 py-0.5 text-[11px] font-semibold text-purple-700 hover:bg-purple-50"
                        >
                          Apply this suggestion
                        </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {msg.data?.explanations && msg.data.explanations.length > 0 && (
                  <div className="mt-3 space-y-3">
                    {msg.data.explanations.map((exp, idx) => (
                      <AIExplanationCard
                        key={exp.id || `${msg.id}-ex-${idx}`}
                        explanation={exp}
                        onJumpToTarget={(target) => {
                          const occurrence = target?.step_uid || target?.message_id;
                          if (occurrence) {
                            emitFocusMessage(occurrence);
                          }
                        }}
                      />
                    ))}
                  </div>
                )}

                {msg.data?.diagnostics && msg.data.diagnostics.length > 0 && (
                  <TroubleshootingPanel
                    diagnostics={msg.data.diagnostics}
                    referenceFlow={msg.data.reference_flow}
                    notes={msg.data.notes}
                    onApplyReference={qaOnly ? undefined : onApplySequence}
                    onFocusMessage={(id) => emitFocusMessage(id)}
                    focusedMessageId={focusedMessageId}
                  />
                )}

                {!qaOnly && !!msg.data?.test_case_steps?.length && (
                  <div className="mt-4 w-full max-w-full space-y-2 rounded-lg border border-gray-200 bg-gray-50 p-3 text-xs">
                    <h4 className="flex items-center gap-2 text-sm font-semibold text-gray-700">
                      <span className="h-2 w-2 rounded-full bg-blue-500" />
                      Sequence Flow
                    </h4>
                    {msg.data.test_case_steps.map((step, idx) => {
                      const messageId = step.id || `generated-${idx}`;
                      const isFocused = focusedMessageId === messageId;
                      const toggleFocus = () => emitFocusMessage(isFocused ? null : messageId);
                      return (
                        <div key={messageId} className="flex min-w-0 items-center gap-3">
                          <span className="flex h-5 w-5 flex-shrink-0 items-center justify-center rounded-full bg-blue-100 text-blue-600 font-bold">
                            {idx + 1}
                          </span>
                          <button
                            type="button"
                            onClick={toggleFocus}
                            className={clsx(
                              'flex-1 min-w-0 rounded border bg-white p-2 text-left shadow-sm transition-all',
                              isFocused ? 'border-blue-500 bg-blue-50/70' : 'border-gray-200 hover:border-blue-200 hover:bg-blue-50/40',
                            )}
                          >
                            <div className="mb-1 flex flex-wrap items-center justify-between gap-2 text-[11px] text-gray-500">
                              <span className="rounded bg-blue-50 px-1.5 font-mono text-blue-700">{step.protocol}</span>
                              <div className="flex items-center gap-2">
                                <span className="font-mono text-gray-400">
                                  {step.src} &rarr; {step.dst}
                                </span>
                                <span
                                  className={clsx(
                                    'rounded-full border px-1.5 font-semibold',
                                    isFocused ? 'border-blue-500 text-blue-600' : 'border-gray-200 text-gray-500',
                                  )}
                                  title="Click to focus this step in the preview."
                                >
                                  {messageId}
                                </span>
                                <button
                                  type="button"
                                  onClick={(event) => {
                                    event.preventDefault();
                                    event.stopPropagation();
                                    emitFocusMessage(messageId);
                                  }}
                                  className="rounded-full border border-blue-200 px-2 py-0.5 text-[10px] font-semibold text-blue-600 transition hover:bg-blue-50"
                                >
                                  Jump
                                </button>
                              </div>
                            </div>
                            <div className="font-medium text-gray-800 break-words">{step.label}</div>
                            <div className="text-gray-500 whitespace-pre-wrap break-words" title={step.summary}>
                              {step.summary || 'No description available'}
                            </div>
                          </button>
                        </div>
                      );
                    })}
                    <div className="flex gap-2 pt-2">
                      <button
                        onClick={() => handleOptimize(msg.data!.test_case_steps!)}
                        className="inline-flex items-center gap-1.5 rounded border border-blue-200 bg-white px-3 py-1.5 text-xs font-medium text-blue-700 hover:bg-blue-50 disabled:opacity-50"
                        disabled={isLoading}
                      >
                        <Sparkles size={12} />
                        Optimize
                      </button>
                      {onApplySequence && (
                        <div className="inline-flex overflow-hidden rounded border border-gray-200 bg-white shadow-sm">
                          <button
                            type="button"
                            onClick={() =>
                              onApplySequence(msg.data!.test_case_steps!, { mode: 'append', previewId: msg.data?.previewId })
                            }
                            className="inline-flex items-center gap-1.5 bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-blue-700"
                            title="Add these steps to the current flow."
                          >
                            <ArrowRightCircle size={12} />
                            Add to flow
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              onApplySequence(msg.data!.test_case_steps!, { mode: 'replace', previewId: msg.data?.previewId })
                            }
                            className="inline-flex items-center gap-1.5 border-l border-gray-200 bg-red-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-red-700"
                            title="Replace the current flow with these steps (clears current steps)."
                          >
                            <ArrowRightCircle size={12} />
                            Replace flow
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                )}

                {!qaOnly && msg.data?.optimization_result && (
                  <div className="mt-4 space-y-2 rounded-lg border border-green-200 bg-green-50 p-3 text-xs">
                    <h4 className="flex items-center gap-2 text-sm font-semibold text-green-800">
                      <Check size={14} />
                      Optimization Report
                    </h4>
                    {msg.data.optimization_result.suggestions?.length ? (
                      msg.data.optimization_result.suggestions.map((sug: OptimizationSuggestion, idx: number) => (
                        <div key={idx} className="rounded border border-green-100 bg-white p-2">
                          <div className="font-mono font-bold text-gray-700">{sug.message_id}</div>
                          <div className="text-red-600">Inconsistent: {Object.keys(sug.overrides || {}).join(', ')}</div>
                          <div className="text-gray-500">{sug.reason}</div>
                        </div>
                      ))
                    ) : (
                      <div className="italic text-green-700">All IEs appear consistent.</div>
                    )}
                  </div>
                )}
                </div>
                {!qaOnly && (
                  <span className="mt-1 px-1 text-[10px] text-gray-400">
                    {new Date(msg.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                  </span>
                )}
                {qaOnly && msg.role === 'assistant' && msg.content?.trim() && !msg.data?.isStreaming && (
                  <AnswerActions content={msg.content} onEditQuestion={isReadOnly || !msg.content.startsWith('Request failed:') ? undefined : () => {
                    const priorQuestion = messages.slice(0, messages.findIndex((message) => message.id === msg.id)).reverse().find((message) => message.role === 'user');
                    if (priorQuestion) { setInput(priorQuestion.content); focusComposerEnd(); }
                  }} />
                )}
              </div>
            </div>
            </div>
          ))}
          <div ref={messagesEndRef} />
        </div>
        {!isAtBottom && (
          <div className="pointer-events-none absolute inset-x-0 bottom-3 flex justify-end px-4">
            <button
              type="button"
              onClick={() => scrollToBottom(true)}
              className={clsx(
                'pointer-events-auto inline-flex items-center gap-2 rounded-full border px-3 py-1.5 text-xs font-semibold shadow-lg transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/60',
                hasNewMessages ? 'border-blue-200 bg-blue-600 text-white hover:bg-blue-500' : 'border-gray-200 bg-white text-gray-700 hover:border-blue-200 hover:text-blue-700',
              )}
            >
              <ArrowDown className="h-4 w-4" />
              {hasNewMessages ? 'New responses' : 'Jump to latest'}
            </button>
          </div>
        )}
      </div>

      <form hidden={qaOnly && isReadOnly} onSubmit={handleSubmit} className={clsx('border-t border-gray-100 p-4', qaOnly && 'bg-white sm:px-6')}>
        {!qaOnly && needsPreviewActionChoice && previewMode === 'ai' && currentPreviewEntry && (
          <div className="mb-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
            <div className="font-semibold text-amber-900">AI needs your choice</div>
            <div className="text-[11px]">Append to the current draft or replace it?</div>
            <div className="mt-2 flex flex-wrap gap-2">
              <button
                type="button"
                className="rounded-full border border-green-200 bg-white px-3 py-1 text-[11px] font-semibold text-green-700 hover:bg-green-50"
                onClick={() => {
                  previewActionHintOverrideRef.current = 'append';
                  setInput('Append these steps to the current draft.');
                  handleSubmit(undefined, 'Append these steps to the current draft.');
                }}
              >
                Append to draft
              </button>
              <button
                type="button"
                className="rounded-full border border-red-200 bg-white px-3 py-1 text-[11px] font-semibold text-red-700 hover:bg-red-50"
                onClick={() => {
                  previewActionHintOverrideRef.current = 'replace';
                  setInput('Replace the current draft with these steps.');
                  handleSubmit(undefined, 'Replace the current draft with these steps.');
                }}
              >
                Replace draft
              </button>
              <button
                type="button"
                className="rounded-full border border-gray-200 bg-white px-3 py-1 text-[11px] font-semibold text-gray-600 hover:bg-gray-50"
                onClick={() => setNeedsPreviewActionChoice(false)}
              >
                Dismiss
              </button>
            </div>
          </div>
        )}
        {!qaOnly && (
          <div className="mb-2 flex items-center gap-2 rounded-lg border border-gray-200 bg-gray-50 px-3 py-2 text-[11px] text-gray-700">
            <Sparkles size={14} className="text-blue-500" />
            {previewMode === 'ai' && currentPreviewEntry ? (
              <div className="leading-snug">
                Editing AI draft: <span className="font-semibold text-gray-900">{currentPreviewEntry.title || currentPreviewEntry.id}</span>. Ask AI to revise it, then add or replace the current flow from the preview panel.
              </div>
            ) : (
              <div className="leading-snug">
                Current flow selected. Ask AI to create a separate draft, review it in the preview panel, then add or replace the current flow.
              </div>
            )}
          </div>
        )}
        {!qaOnly && currentSelection && (
          <div className="mb-2 text-[11px] text-gray-500">
            Currently focusing:
            <span className="font-semibold text-gray-800">{currentSelection.title}</span>
          </div>
        )}
        {!qaOnly && pendingContextSelection && (
          <SelectionAttachment
            selection={pendingContextSelection}
            onRemove={onClearPendingSelection}
            onFocusStep={emitFocusMessage}
          />
        )}
        {isLoading && !qaOnly && serverChatProvider === 'upstream' && (
          <div className="flex justify-center pb-2">
            <button type="button" onClick={() => abortStreamRef.current?.()} className="inline-flex items-center gap-1.5 rounded-full border border-gray-200 bg-white px-3 py-1 text-xs font-medium text-gray-600 shadow-sm hover:bg-gray-50">
              <span className="h-2 w-2 rounded-sm bg-gray-500" />Stop generating
            </button>
          </div>
        )}
        <div className={qaOnly ? 'mx-auto w-full max-w-4xl' : undefined}>
          {qaOnly && !questionSelection && [currentContextSelection, pendingContextSelection].some(Boolean) && (
            <div className="ai-question-context">
              <button type="button" onClick={() => setExcludedSelectionIds([])}>Include selection</button>
            </div>
          )}
          {qaOnly && questionSelection && (
            <SelectionAttachment selection={questionSelection} onRemove={removeQuestionSelection} onFocusStep={emitFocusMessage} />
          )}
          <ChatComposer
            qaOnly={qaOnly}
            hasActiveCase={activeSequence.length > 0}
            isReadOnly={isReadOnly}
            isDragActive={isDragActive}
            composerDisabled={composerDisabled}
            taskHint={taskHint}
            taskHintOptions={TASK_HINT_OPTIONS}
            taskHintMenuOpen={taskHintMenuOpen}
            setTaskHintMenuOpen={setTaskHintMenuOpen}
            taskHintMenuRef={taskHintMenuRef}
            onTaskHintChange={setTaskHint}
            handleDragEnter={handleDragEnter}
            handleDragLeave={handleDragLeave}
            handleDragOver={handleDragOver}
            handleDrop={handleDrop}
            input={input}
            onInputChange={setInput}
            onPaste={handlePaste}
            onSubmit={handleSubmit}
            inputRef={inputRef}
            accept={ATTACHMENT_ACCEPT}
            fileInputRef={fileInputRef}
            onAttachmentButton={handleAttachmentButton}
            onAttachmentChange={handleAttachmentChange}
            pendingAttachments={pendingAttachments}
            formatBytes={formatBytes}
            removeAttachment={removeAttachment}
            attachmentError={attachmentError}
          />
        </div>
      </form>

      <AIChatSettingsModal
        isOpen={settingsOpen}
        dialogRef={settingsDialogRef}
        closeSettings={closeSettings}
        saveSettings={saveSettings}
        resetSettings={resetSettings}
        settingsDraft={settingsDraft}
        setSettingsDraft={setSettingsDraft}
        serverHasKey={serverHasKey}
        serverDefaultMode={serverDefaultMode}
        runUpstreamProbe={runUpstreamProbe}
        upstreamProbeLoading={upstreamProbeLoading}
        upstreamProbeResult={upstreamProbeResult}
        upstreamProbeError={upstreamProbeError}
      />
    </div>
  );
}

const MessageRefTag = ({
  id,
  active,
  onClick,
}: {
  id: string;
  active: boolean;
  onClick?: (id: string) => void;
}) => {
  if (!id) return null;
  return (
    <button
      type="button"
      onClick={() => onClick?.(id)}
      className={clsx(
        'rounded-full border px-2 py-0.5 text-[11px] font-semibold transition-colors',
        active ? 'border-blue-500 bg-blue-50 text-blue-700' : 'border-gray-200 bg-white text-gray-500 hover:border-blue-200 hover:text-blue-600',
      )}
    >
      {id}
    </button>
  );
};

function TroubleshootingPanel({
  diagnostics,
  referenceFlow,
  notes,
  onApplyReference,
  onFocusMessage,
  focusedMessageId,
}: {
  diagnostics: DiagnosticItem[];
  referenceFlow?: GeneratedStep[];
  notes?: string;
  onApplyReference?: (steps: GeneratedStep[], options?: ApplySequenceOptions) => void;
  onFocusMessage?: (id: string | null) => void;
  focusedMessageId?: string | null;
}) {
  return (
    <div className="mt-4 space-y-3 rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs">
      <h4 className="flex items-center gap-2 text-sm font-semibold text-amber-800">
        <Sparkles size={14} />
        Troubleshooting Insights
      </h4>
      {notes && (
        <div
          className="prose prose-amber prose-sm max-w-none leading-relaxed text-amber-900 prose-p:mb-3 prose-ul:list-disc prose-ol:list-decimal prose-ul:mb-3 prose-ol:mb-3 prose-li:my-1 prose-strong:text-amber-900 prose-code:rounded prose-code:bg-amber-100 prose-code:px-1.5 prose-code:py-0.5 prose-code:text-[13px] prose-code:text-amber-900"
        >
          <ReactMarkdown remarkPlugins={REMARK_PLUGINS}>{notes}</ReactMarkdown>
        </div>
      )}
      {diagnostics.length ? (
        diagnostics.map((diag, idx) => (
          <div key={idx} className="rounded border border-amber-200 bg-white p-2">
            <div className="text-xs font-semibold text-amber-900">{diag.issue || 'Potential issue'}</div>
            {diag.ie && <div className="text-[11px] text-amber-700">IE: {diag.ie}</div>}
            {diag.message_ids?.length ? (
              <div className="mt-1 flex flex-wrap gap-1">
                {diag.message_ids.map((mid) => (
                  <MessageRefTag
                    key={`${diag.issue}-${mid}`}
                    id={mid}
                    active={focusedMessageId === mid}
                    onClick={(value) => {
                      if (!onFocusMessage) return;
                      onFocusMessage(focusedMessageId === value ? null : value);
                    }}
                  />
                ))}
              </div>
            ) : null}
            <div className="text-gray-600">{diag.suggestion || 'Review signaling details above.'}</div>
            {typeof diag.confidence === 'number' && (
              <div className="text-[11px] text-gray-400">Confidence: {(diag.confidence * 100).toFixed(0)}%</div>
            )}
          </div>
        ))
      ) : (
        <div className="rounded border border-dashed border-amber-300 p-2 text-amber-700">No specific issues detected.</div>
      )}
      {referenceFlow && referenceFlow.length > 0 && (
        <div className="rounded-lg border border-amber-200 bg-white p-3">
          <div className="mb-2 flex items-center justify-between">
            <span className="text-sm font-semibold text-amber-900">Reference Flow</span>
            {onApplyReference && (
              <div className="flex items-center gap-3 text-xs font-semibold">
                <button
                  type="button"
                  onClick={() => onApplyReference(referenceFlow, { mode: 'append' })}
                  className="text-blue-600 hover:underline"
                >
                  Append reference
                </button>
                <button
                  type="button"
                  onClick={() => onApplyReference(referenceFlow, { mode: 'replace' })}
                  className="text-red-600 hover:underline"
                  title="Replace the workspace with the reference flow (clears current steps)."
                >
                  Replace workspace
                </button>
              </div>
            )}
          </div>
          <div className="space-y-2">
            {referenceFlow.map((step, idx) => {
              const messageId = step.id || `reference-${idx}`;
              const isFocused = focusedMessageId === messageId;
              return (
                <button
                  key={`${messageId}-${idx}`}
                  type="button"
                  onClick={() => {
                    if (!onFocusMessage) return;
                    onFocusMessage(isFocused ? null : messageId);
                  }}
                  className={clsx(
                    'w-full rounded border px-2 py-2 text-left text-xs',
                    isFocused ? 'border-blue-500 bg-blue-50/70' : 'border-gray-200 bg-gray-50 hover:border-blue-200',
                  )}
                >
                  <div className="flex items-center justify-between text-[11px] text-gray-500">
                    <span className="font-semibold text-blue-600">{step.protocol}</span>
                    <span className="font-mono text-gray-400">
                      {step.src} → {step.dst}
                    </span>
                  </div>
                  <div className="text-sm font-medium text-gray-800">{step.label}</div>
                  <div className="text-[11px] text-gray-500">{step.summary || 'No summary'}</div>
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

function TypingIndicator({
  ticker,
  tickerOpacity = 1,
  mode = 'full',
}: {
  ticker?: string | null;
  tickerOpacity?: number;
  mode?: 'full' | 'tickerOnly';
}) {
  return (
    <div className="flex flex-col gap-1 text-sm text-gray-500">
      {mode === 'full' && (
        <div className="flex items-center gap-2">
          <span className="font-medium text-gray-600">AI is generating</span>
          <div className="flex gap-1">
            {[0, 1, 2].map((idx) => (
              <span
                key={idx}
                className="h-1.5 w-1.5 animate-bounce rounded-full bg-blue-500"
                style={{ animationDelay: `${idx * 0.15}s` }}
              />
            ))}
          </div>
        </div>
      )}
      {ticker && (
        <div
          className="flex items-center gap-2 text-xs text-blue-600 transition-all duration-500 ease-in-out"
          style={{
            opacity: tickerOpacity,
            transform: tickerOpacity === 0 ? 'translateY(4px)' : 'translateY(0)',
          }}
        >
          <Sparkles className="h-3.5 w-3.5 opacity-80" />
          <span className="font-medium leading-snug">{ticker}</span>
        </div>
      )}
    </div>
  );
}

function AgentActivityTimeline({ activities }: { activities: AgentActivity[] }) {
  if (!activities.length) {
    return (
      <div className="ai-agent-activity ai-agent-activity-empty" role="status" aria-label="Starting Codex" aria-live="polite">
        <Loader2 className="h-3.5 w-3.5 animate-spin" />
      </div>
    );
  }

  return (
    <ol className="ai-agent-activity" aria-label="Codex activity" aria-live="polite" aria-relevant="additions text">
      {activities.map((activity) => {
        const Icon = activity.status === 'running'
          ? Loader2
          : activity.status === 'failed'
            ? AlertCircle
            : Check;
        return (
          <li key={activity.id} className="ai-agent-activity-row" data-status={activity.status}>
            <Icon className={clsx('h-3.5 w-3.5 shrink-0', activity.status === 'running' && 'animate-spin')} aria-hidden="true" />
            <div className="min-w-0 flex-1">
              <div className="flex min-w-0 flex-wrap items-baseline gap-x-1.5">
                <span className="font-medium text-gray-700">{AGENT_TOOL_LABELS[activity.tool] || activity.tool}</span>
                {activity.input_summary && <span className="min-w-0 break-words text-gray-500">{activity.input_summary}</span>}
              </div>
              {activity.result_summary && <p className="ai-agent-activity-result">{activity.result_summary}</p>}
            </div>
            {typeof activity.elapsed_ms === 'number' && (
              <span className="shrink-0 tabular-nums text-gray-400">{activity.elapsed_ms} ms</span>
            )}
          </li>
        );
      })}
    </ol>
  );
}

type PreviewAction = 'keep' | 'replace' | 'append' | 'clear';

type PreviewFlowContext = {
  sourceMessageId: string;
  sourceMessageIndex: number;
  source: AIPreviewSource;
  attachments?: PreviewAttachmentSummary;
  targetPreviewId?: string | null;
  previewModeAtSend?: PreviewPaneMode;
};

const normalizePreviewAction = (value: unknown): PreviewAction | null => {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase();
  if (normalized === 'keep' || normalized === 'replace' || normalized === 'append' || normalized === 'clear') {
    return normalized;
  }
  return null;
};

const isAgentActivity = (value: unknown): value is AgentActivity => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const activity = value as Record<string, unknown>;
  return typeof activity.id === 'string' && typeof activity.tool === 'string' &&
    (activity.status === 'running' || activity.status === 'completed' || activity.status === 'failed');
};

const formatOptimizationReport = (data: OptimizationResult | null | undefined) => {
  if (!data) return 'Optimization complete. No inconsistencies detected.';
  const suggestions = Array.isArray(data.suggestions) ? data.suggestions : [];
  const conflicts = Array.isArray(data.conflicts) ? data.conflicts : [];
  const total = suggestions.length + conflicts.length;
  if (!total) return 'Optimization complete. No inconsistencies detected.';
  const lines: string[] = [];
  suggestions.slice(0, 5).forEach((sug: OptimizationSuggestion, idx: number) => {
    const keys = Object.keys(sug?.overrides || {}).join(', ') || 'IE fields';
    lines.push(`${idx + 1}. ${sug?.message_id || 'step'} → align ${keys}`);
  });
  conflicts.slice(0, 3).forEach((conf: { ie?: string; details?: string }) => {
    if (conf?.ie && conf?.details) {
      lines.push(`Conflict ${conf.ie}: ${conf.details}`);
    }
  });
  return `Optimization complete. Found ${total} issue${total > 1 ? 's' : ''}.\n${lines.join('\n')}`;
};

const formatBytes = (bytes: number) => {
  if (!bytes) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  return `${(kb / 1024).toFixed(1)} MB`;
};

type OptimizationRequestItem = {
  uid: string;
  message_id: string;
  ie_values: IEValueOverride[];
};

const flattenIEValuesFromNodes = (nodes?: IENode[]): IEValueOverride[] => {
  const values: IEValueOverride[] = [];
  const walk = (list?: IENode[], trail: string[] = []) => {
    if (!list) return;
    list.forEach((node) => {
      if (!node) return;
      if (node.type === 'leaf') {
        const path = [...trail, node.label || 'IE'].filter((token) => token);
        values.push({
          key: node.label || 'IE',
          value: String(node.value ?? ''),
          path,
          nodeId: node.id,
        });
      } else if (node.type === 'container') {
        walk(node.children, [...trail, node.label || 'Group']);
      }
    });
  };
  walk(nodes);
  return values;
};

const buildOptimizationItemsFromSequence = (sequence: TestStep[]): OptimizationRequestItem[] => {
  return sequence
    .filter((step) => step.type === 'message')
    .map((step) => {
      const msg = step as MessageStep;
      const ie_values = [
        ...flattenIEValuesFromNodes(msg.mandatoryIEs),
        ...flattenIEValuesFromNodes(msg.optionalIEs),
      ];
      return {
        uid: msg.id,
        message_id: msg.id,
        ie_values,
      };
    })
    .filter((item) => item.ie_values.length > 0);
};

const buildOptimizationItemsFromGenerated = (steps?: GeneratedStep[]): OptimizationRequestItem[] => {
  if (!steps) return [];
  return steps
    .map((step, index) => ({
      uid: step.id || `generated-${index}`,
      message_id: step.id || `generated-${index}`,
      ie_values: step.ie_values || [],
    }))
    .filter((item) => item.ie_values.length > 0);
};

const summarizeSerializedAttachments = (attachments?: SerializedAttachment[]): PreviewAttachmentSummary | undefined => {
  if (!attachments || !attachments.length) return undefined;
  let imageCount = 0;
  let otherCount = 0;
  attachments.forEach((att) => {
    if (att.kind === 'image') imageCount += 1;
    else otherCount += 1;
  });
  if (!imageCount && !otherCount) return undefined;
  return { imageCount, otherCount };
};

const inferPreviewSource = (summary?: PreviewAttachmentSummary): AIPreviewSource => {
  if (summary?.imageCount) return 'image_upload';
  return 'chat';
};

const mapPreviewIntent = (intent?: string | null): PreviewIntent | undefined => {
  if (!intent) return undefined;
  if (intent === 'generation' || intent === 'troubleshooting' || intent === 'clarification' || intent === 'general' || intent === 'mixed') {
    return intent as PreviewIntent;
  }
  if (intent === 'case_generation') return 'generation';
  if (intent === 'troubleshooting') return 'troubleshooting';
  if (intent === 'clarification_needed') return 'clarification';
  if (intent === 'general') return 'general';
  if (intent === 'mixed') return 'mixed';
  return undefined;
};

const detectAttachmentKindFromFile = (file: File): AttachmentKind => {
  const extension = file.name?.split('.').pop()?.toLowerCase() || '';
  if (file.type.startsWith('image/') || ['png', 'jpg', 'jpeg', 'bmp'].includes(extension)) return 'image';
  return 'other';
};

const readFileAsBase64 = (file: File): Promise<string> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error || new Error('Failed to read file'));
    reader.readAsDataURL(file);
  });

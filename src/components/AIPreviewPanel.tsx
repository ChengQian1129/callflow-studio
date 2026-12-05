import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { retainedVirtualizerOptions } from '../utils/retainedVirtualizer';
import { scrollBehaviorForMotion } from '../utils/motion';
import clsx from 'clsx';
import {
  Activity,
  AlertTriangle,
  ArrowRightCircle,
  Clock,
  LayoutList,
  ListChecks,
  Rows,
  GitBranch,
  Loader2,
  Paperclip,
  Search,
  Sparkles,
  ChevronDown,
  ChevronUp,
  X,
} from 'lucide-react';
import type {
  ApplySequenceOptions,
  GeneratedStep,
  AIPreviewEntry,
  PreviewSelection,
  PreviewSelectionSource,
  PreviewAttachmentSummary,
  PreviewIntent,
  PreviewFeatureTag,
  WorkspaceApplyMode,
} from '../types/ai';
import type { MessageStep, TestStep } from '../types/ie';
import SignalingDiagram, { DiagramStep } from './SignalingDiagram';
import { useAuth } from '../contexts/useAuth';
import { isLikelyCustomUpstream, loadCustomSettingsOverrides } from './ai-chat/aiSettings';

export type PreviewMode = 'workspace' | 'ai';
type ViewStyle = 'list' | 'swimlane';

const EMPTY_GENERATED_STEPS: GeneratedStep[] = [];

interface HighlightPreviewContext {
  previewId?: string;
  highlightedStepIds?: Set<string>;
}

interface AIPreviewPanelProps {
  mode: PreviewMode;
  onModeChange?: (mode: PreviewMode) => void;
  embedded?: boolean;
  contextOnly?: boolean;
  showModeToggle?: boolean;
  workspaceSteps: TestStep[];
  aiPreviews: AIPreviewEntry[];
  activePreviewId: string | null;
  onPreviewSelected?: (entry: AIPreviewEntry) => void;
  onAppendToActiveDraft?: (entry: AIPreviewEntry) => void;
  onReplaceDraft?: (entry: AIPreviewEntry) => void | Promise<void>;
  onBranchDraft?: (entry: AIPreviewEntry) => void;
  onSaveToShelf?: (entry: AIPreviewEntry) => void;
  focusedMessageId: string | null;
  onFocusChange: (id: string | null) => void;
  onApplySequence?: (steps: GeneratedStep[], options?: ApplySequenceOptions) => void;
  onSendSelectionToChat?: (selection: PreviewSelection) => void;
  onRetryPersist?: (entry: AIPreviewEntry) => void;
  highlightedStepIds?: Set<string>;
  highlightPreviewContext?: HighlightPreviewContext;
}

interface PreviewSlice {
  id: string;
  protocol: string;
  label: string;
  src: string;
  dst: string;
  summary?: string;
  direction?: 'uplink' | 'downlink';
  styleVariant?: 'default' | 'success';
}

const formatTime = (value?: string | number) => {
  if (!value) return 'N/A';
  try {
    const date = typeof value === 'number' ? new Date(value) : new Date(value);
    return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch {
    return 'N/A';
  }
};

const mapWorkspaceSteps = (steps: MessageStep[]): PreviewSlice[] =>
  steps.map((step) => ({
    id: step.id,
    protocol: step.protocol || 'Message',
    label: step.messageName || step.summary || step.comment || 'Message',
    src: step.source || 'UE',
    dst: step.target || 'gNB',
    summary: step.description || step.summary || step.comment,
      direction: step.direction === 'unknown' ? undefined : step.direction,
    styleVariant: step.styleVariant,
  }));

const mapGeneratedSteps = (steps: GeneratedStep[] = []): PreviewSlice[] =>
  steps.map((step, index) => ({
    id: step.id || `generated-${index}`,
    protocol: step.protocol || 'Message',
    label: step.label || `Step ${index + 1}`,
    src: step.src || 'UE',
    dst: step.dst || 'Network',
    summary: step.summary,
  }));

const convertToDiagramSteps = (slices: PreviewSlice[]): DiagramStep[] =>
  slices.map((step, index) => ({
    id: step.id ? `${step.id}-${index}` : `diagram-step-${index}`,
    focusId: step.id,
    protocol: step.protocol,
    messageName: step.label,
    source: step.src,
    target: step.dst,
    summary: step.summary,
    direction: step.direction,
    styleVariant: step.styleVariant,
  }));

const describeStepLabel = (step: MessageStep | GeneratedStep, fallback: string): string => {
  if ('messageName' in step && step.messageName) {
    return step.messageName;
  }
  if ('label' in step && step.label) {
    return step.label;
  }
  if ('summary' in step && step.summary) {
    return step.summary;
  }
  return fallback;
};

const intentBadge = (intent?: PreviewIntent | string) => {
  const normalized: PreviewIntent | undefined =
    intent === 'generation' ||
    intent === 'troubleshooting' ||
    intent === 'clarification' ||
    intent === 'general' ||
    intent === 'mixed'
      ? intent
      : intent === 'case_generation'
        ? 'generation'
        : intent === 'clarification_needed'
          ? 'clarification'
          : intent === 'troubleshooting'
            ? 'troubleshooting'
            : undefined;
  switch (normalized) {
    case 'generation':
      return { label: 'Generate', bg: 'bg-sky-700', text: 'text-white' };
    case 'troubleshooting':
      return { label: 'Troubleshoot', bg: 'bg-amber-700', text: 'text-white' };
    case 'clarification':
      return { label: 'Clarify', bg: 'bg-emerald-700', text: 'text-white' };
    case 'mixed':
      return { label: 'Mixed', bg: 'bg-purple-700', text: 'text-white' };
    case 'general':
      return { label: 'General', bg: 'bg-slate-600', text: 'text-white' };
    default:
      return { label: 'AI', bg: 'bg-slate-700', text: 'text-slate-100' };
  }
};

const formatSourceLabel = (entry: AIPreviewEntry) => {
  const source = entry.source || 'chat';
  if (source === 'chat') {
    if (entry.sourceMessageIndex) return `From chat #${entry.sourceMessageIndex}`;
    return 'From chat';
  }
  if (source === 'image_upload') {
    return 'From image upload';
  }
  return 'Unknown source';
};

const renderAttachmentSummary = (attachments?: PreviewAttachmentSummary) => {
  if (!attachments) return null;
  const chips: { label: string; count: number }[] = [];
  if (attachments.imageCount) chips.push({ label: 'IMG', count: attachments.imageCount });
  if (attachments.otherCount) chips.push({ label: 'Files', count: attachments.otherCount });
  if (!chips.length) return null;
  return (
    <div className="flex flex-wrap items-center gap-1 text-[10px] text-slate-400">
      {chips.map((chip) => (
        <span key={chip.label} className="inline-flex items-center gap-0.5 rounded border border-slate-600/60 px-1 py-0.5">
          <Paperclip size={10} />
          {chip.label}×{chip.count}
        </span>
      ))}
    </div>
  );
};

const featurePalette: Record<PreviewFeatureTag, { label: string; className: string }> = {
  steps: { label: 'Test case', className: 'bg-sky-100 text-sky-700 border-sky-200' },
  diagnostics: { label: 'Diagnostics', className: 'bg-amber-100 text-amber-700 border-amber-200' },
  clarifications: { label: 'Clarifications', className: 'bg-emerald-100 text-emerald-700 border-emerald-200' },
  ie_suggestions: { label: 'IE Advice', className: 'bg-rose-50 text-rose-700 border-rose-200' },
};

const renderFeatureTags = (features?: PreviewFeatureTag[]) => {
  if (!features || !features.length) return null;
  const unique = Array.from(new Set(features));
  return (
    <div className="mt-1 flex flex-wrap gap-1 text-[10px]">
      {unique.map((tag) => {
        const palette = featurePalette[tag];
        if (!palette) return null;
        return (
          <span
            key={tag}
            className={clsx('inline-flex items-center gap-1 rounded border px-1.5 py-0.5 font-semibold', palette.className)}
          >
            <Sparkles size={10} />
            {palette.label}
          </span>
        );
      })}
    </div>
  );
};

export default function AIPreviewPanel({
  mode,
  onModeChange,
  embedded = false,
  contextOnly = false,
  showModeToggle = false,
  workspaceSteps,
  aiPreviews,
  activePreviewId,
  onPreviewSelected,
  onAppendToActiveDraft,
  onReplaceDraft,
  onBranchDraft,
  onSaveToShelf,
  focusedMessageId,
  onFocusChange,
  onApplySequence,
  onSendSelectionToChat,
  onRetryPersist,
  highlightedStepIds,
  highlightPreviewContext,
}: AIPreviewPanelProps) {
  const { token, user } = useAuth();
  const [viewStyle, setViewStyle] = useState<ViewStyle>(contextOnly || embedded ? 'list' : 'swimlane');
  const [headerExpanded, setHeaderExpanded] = useState(embedded);
  const listContainerRef = useRef<HTMLDivElement>(null);
  const [selectedStepKeys, setSelectedStepKeys] = useState<Set<string>>(new Set());
  const [messageSearch, setMessageSearch] = useState('');
  const [historyFilter, setHistoryFilter] = useState<'all' | PreviewFeatureTag>('all');
  const [copiedFixPrompt, setCopiedFixPrompt] = useState(false);
  const [previewFixLoading, setPreviewFixLoading] = useState(false);
  const [previewFixError, setPreviewFixError] = useState<string | null>(null);
  const [previewFixNotice, setPreviewFixNotice] = useState<string | null>(null);
  const [previewFixMode, setPreviewFixMode] = useState<'auto' | 'manual' | null>(null);
  const supportTokenRef = useRef<string | null>(null);
  const autoFixAttemptedRef = useRef<Set<string>>(new Set());
  const workspaceMessageSteps = useMemo(
    () => workspaceSteps.filter((step): step is MessageStep => step.type === 'message'),
    [workspaceSteps],
  );
  const workspaceSlices = useMemo(() => mapWorkspaceSteps(workspaceMessageSteps), [workspaceMessageSteps]);
  const workspaceIdentity = JSON.stringify(workspaceMessageSteps.map((step) => step.id));
  useEffect(() => {
    // A different flow must not inherit checkbox positions from the previous case.
    setSelectedStepKeys(new Set());
  }, [workspaceIdentity]);
  const selectedPreview = useMemo(() => {
    if (!aiPreviews.length) return null;
    const byId = aiPreviews.find((entry) => entry.id === activePreviewId);
    return byId || aiPreviews[aiPreviews.length - 1];
  }, [aiPreviews, activePreviewId]);
  const activePreviewKey = selectedPreview?.id;
  const previewSteps =
    selectedPreview && Array.isArray(selectedPreview.displaySteps)
      ? selectedPreview.displaySteps
      : selectedPreview?.steps ?? EMPTY_GENERATED_STEPS;
  const previewSlices = useMemo(() => mapGeneratedSteps(previewSteps), [previewSteps]);
  const emptyWorkspace = !workspaceSlices.length;
  const emptyAI = !aiPreviews.length;
  const isAppliedDraft = selectedPreview?.state === 'applied';
  const isStaleDraft = selectedPreview?.state === 'stale';
  const applyModeByPreviewIdRef = useRef<Map<string, WorkspaceApplyMode>>(new Map());
  const [applyWorkspaceMode, setApplyWorkspaceMode] = useState<WorkspaceApplyMode>('append');
  const defaultWorkspaceApplyMode: WorkspaceApplyMode = selectedPreview?.previewAction === 'replace' ? 'replace' : 'append';

  useEffect(() => {
    if (!selectedPreview) return;
    const cached = applyModeByPreviewIdRef.current.get(selectedPreview.id);
    setApplyWorkspaceMode(cached ?? defaultWorkspaceApplyMode);
  }, [defaultWorkspaceApplyMode, selectedPreview]);

  const handleApplyModeChange = (nextMode: WorkspaceApplyMode) => {
    if (!selectedPreview) return;
    applyModeByPreviewIdRef.current.set(selectedPreview.id, nextMode);
    setApplyWorkspaceMode(nextMode);
  };
  const applyBlockInfo = useMemo(() => {
    if (!selectedPreview) {
      return { blocked: 0, total: 0, canApply: false };
    }
    const display = Array.isArray(selectedPreview.displaySteps) ? selectedPreview.displaySteps : selectedPreview.steps;
    const total = display.length;
    if (!total) {
      return { blocked: 0, total: 0, canApply: false };
    }
    const blocked = display.filter((step) => step.applyable === false || step.doc_status === 'stub_invalid' || step.doc_status === 'preview_only')
      .length;
    const canApply = blocked === 0 && selectedPreview.steps.length > 0;
    return { blocked, total, canApply };
  }, [selectedPreview]);
  const blockedPreviewSteps = useMemo(() => {
    if (!selectedPreview) return [];
    const display = Array.isArray(selectedPreview.displaySteps) ? selectedPreview.displaySteps : selectedPreview.steps;
    return display
      .map((step, index) => {
        const rawErrors = (step as { validation_errors?: unknown }).validation_errors;
        const errors = Array.isArray(rawErrors)
          ? rawErrors.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
          : [];
        const shouldBlock =
          step.applyable === false || step.doc_status === 'stub_invalid' || step.doc_status === 'preview_only';
        const fallback: string[] = [];
        if (!errors.length && step.applyable === false) fallback.push('not_applyable');
        if (step.doc_status === 'stub_invalid') fallback.push('stub_invalid');
        if (step.doc_status === 'preview_only') fallback.push('preview_only');
        return shouldBlock
          ? {
              index,
              step,
              errors: errors.length ? errors : fallback,
            }
          : null;
      })
      .filter((item): item is { index: number; step: GeneratedStep; errors: string[] } => Boolean(item));
  }, [selectedPreview]);

  const buildBlockedFixPrompt = () => {
    if (!selectedPreview || blockedPreviewSteps.length === 0) return '';
    const lines: string[] = [];
    lines.push('Please fix the blocked steps in this AI-generated flow.');
    lines.push('Rules:');
    lines.push('- Keep the overall procedure and do not drop steps unless required.');
    lines.push('- Return valid JSON only with an updated full_flow_steps list.');
    lines.push('- Each step must use either message_idx (from [[SUPPORTED_MESSAGES]]) OR a complete message_key.');
    lines.push('- For HTTP/SBI, ensure each response appears after a prior request (reverse from/to).');
    lines.push('');
    lines.push('Blocked steps:');
    blockedPreviewSteps.slice(0, 20).forEach(({ index, step, errors }) => {
      const idxToken =
        (step as unknown as { message_idx?: unknown }).message_idx ?? (step as unknown as { messageIdx?: unknown }).messageIdx;
      const idxLabel = idxToken ? ` | message_idx=${String(idxToken).trim()}` : '';
      const reason = errors.length ? ` | ${errors.join('; ')}` : '';
      lines.push(`${index + 1}. ${step.protocol} ${step.src} -> ${step.dst} | ${step.label}${idxLabel}${reason}`);
    });
    if (blockedPreviewSteps.length > 20) {
      lines.push(`... and ${blockedPreviewSteps.length - 20} more blocked steps (trimmed).`);
    }
    return lines.join('\n');
  };

  const handleCopyFixPrompt = async () => {
    const prompt = buildBlockedFixPrompt();
    if (!prompt) return;
    if (typeof window === 'undefined') return;
    const tryClipboard = async () => {
      try {
        await navigator.clipboard.writeText(prompt);
        return true;
      } catch {
        return false;
      }
    };
    const fallbackCopy = () => {
      try {
        const textarea = document.createElement('textarea');
        textarea.value = prompt;
        textarea.setAttribute('readonly', 'true');
        textarea.style.position = 'fixed';
        textarea.style.left = '0';
        textarea.style.top = '0';
        textarea.style.opacity = '0';
        document.body.appendChild(textarea);
        textarea.focus();
        textarea.select();
        const ok = document.execCommand('copy');
        document.body.removeChild(textarea);
        return ok;
      } catch {
        return false;
      }
    };
    const ok = (await tryClipboard()) || fallbackCopy();
    if (ok) {
      setCopiedFixPrompt(true);
      window.setTimeout(() => setCopiedFixPrompt(false), 1800);
    }
  };

  const ensureSupportToken = useCallback(async (): Promise<string | null> => {
    if (supportTokenRef.current) return supportTokenRef.current;
    if (!token) return null;
    try {
      const res = await fetch('/api/ai/support', {
        headers: {
          Authorization: `Bearer ${token}`,
        },
      });
      if (!res.ok) return null;
      const data = (await res.json()) as { token?: unknown };
      const nextSupportToken = typeof data?.token === 'string' ? data.token : null;
      supportTokenRef.current = nextSupportToken;
      return nextSupportToken;
    } catch {
      return null;
    }
  }, [token]);

  const handleRunPreviewFix = useCallback(
    async (fixMode: 'auto' | 'manual') => {
      if (!selectedPreview || !onReplaceDraft) return;
      if (previewFixLoading) return;
      setPreviewFixError(null);
      setPreviewFixNotice(null);
      setPreviewFixLoading(true);
      setPreviewFixMode(fixMode);
      try {
        const supportToken =
          selectedPreview.supportToken || (selectedPreview.idxEntry ? null : await ensureSupportToken());
        const overrides = loadCustomSettingsOverrides(user?.id ?? null);

        const body: Record<string, unknown> = {
          previewId: selectedPreview.id,
          auto: fixMode === 'auto',
          entry: {
            id: selectedPreview.id,
            displaySteps:
              (selectedPreview.displaySteps && selectedPreview.displaySteps.length ? selectedPreview.displaySteps : selectedPreview.steps) || [],
          },
        };
        if (selectedPreview.idxEntry) {
          body.idxEntry = selectedPreview.idxEntry;
        }
        if (supportToken) {
          body.supportToken = supportToken;
        }
        if (overrides) {
          body.settings = overrides;
        }

        const headers: Record<string, string> = { 'Content-Type': 'application/json' };
        if (!token) {
          throw new Error('Sign in required.');
        }
        headers.Authorization = `Bearer ${token}`;

        const res = await fetch('/api/ai/previews/fix', {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
        });

        if (!res.ok) {
          const errText = await res.text();
          throw new Error(errText || `HTTP ${res.status}`);
        }

        const payload = (await res.json()) as Record<string, unknown>;
        if (payload && typeof payload === 'object' && !Array.isArray(payload) && Boolean(payload.skipped)) {
          const reason = typeof payload.reason === 'string' ? payload.reason : '';
          if (reason === 'no_blocked_steps') {
            setPreviewFixNotice('No blocked steps detected; nothing to fix.');
          } else {
            setPreviewFixNotice(`Auto-fix skipped${reason ? `: ${reason}` : ''}.`);
          }
          return;
        }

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

        const displaySteps: GeneratedStep[] =
          previewFullFlow.length > 0 ? previewFullFlow : previewTestSteps.length > 0 ? previewTestSteps : applySteps;

        if (!displaySteps.length) {
          throw new Error('Preview fix did not return any steps.');
        }

        const payloadMeta =
          payload.meta && typeof payload.meta === 'object' && !Array.isArray(payload.meta)
            ? (payload.meta as Record<string, unknown>)
            : {};
        const mergedMeta: AIPreviewEntry['meta'] = {
          ...(selectedPreview.meta || {}),
          ...payloadMeta,
          ...(fixMode === 'auto' ? { auto_fix_attempted: true } : {}),
        };

        await onReplaceDraft({
          id: selectedPreview.id,
          title: selectedPreview.title,
          steps: applySteps,
          displaySteps,
          createdAt: selectedPreview.createdAt,
          intent: selectedPreview.intent,
          featureTags: selectedPreview.featureTags,
          notes: selectedPreview.notes,
          naturalLanguage: selectedPreview.naturalLanguage,
          source: selectedPreview.source,
          sourceMessageId: selectedPreview.sourceMessageId,
          sourceMessageIndex: selectedPreview.sourceMessageIndex,
          attachments: selectedPreview.attachments,
          diagnostics: selectedPreview.diagnostics,
          clarificationOptions: selectedPreview.clarificationOptions,
          clarifyingQuestions: selectedPreview.clarifyingQuestions,
          ieSuggestions: selectedPreview.ieSuggestions,
          followups: selectedPreview.followups,
          meta: mergedMeta,
          previewAction: 'replace',
          basePreviewId: selectedPreview.basePreviewId ?? null,
        });
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        setPreviewFixError(message);
      } finally {
        setPreviewFixLoading(false);
        setPreviewFixMode(null);
      }
    },
    [ensureSupportToken, onReplaceDraft, previewFixLoading, selectedPreview, token],
  );

  const showSlices = mode === 'workspace' ? workspaceSlices : previewSlices;
  const diagramSteps = useMemo(() => convertToDiagramSteps(showSlices), [showSlices]);
  const filteredSlices = useMemo(() => {
    const terms = viewStyle === 'list' ? messageSearch.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean) : [];
    if (!terms.length) return showSlices.map((step, index) => ({ step, index }));
    return showSlices.flatMap((step, index) => {
      const searchable = [step.protocol, step.label, step.src, step.dst, step.summary, step.id, String(index + 1)]
        .join(' ')
        .toLocaleLowerCase();
      return terms.every(term => searchable.includes(term)) ? [{ step, index }] : [];
    });
  }, [messageSearch, showSlices, viewStyle]);
  const virtualList = viewStyle === 'list' && filteredSlices.length > 200;
  const listVirtualizer = useVirtualizer<HTMLDivElement, HTMLDivElement>({
    ...retainedVirtualizerOptions,
    count: virtualList ? filteredSlices.length : 0,
    getScrollElement: () => listContainerRef.current,
    getItemKey: index => filteredSlices[index].step.id,
    estimateSize: () => 116,
    overscan: 5,
    scrollMargin: 16,
    initialRect: { width: 480, height: 800 },
  });
  const visibleSlices = virtualList
    ? listVirtualizer.getVirtualItems().map(row => ({ ...filteredSlices[row.index], row }))
    : filteredSlices.map(item => ({ ...item, row: undefined }));
  const selectionSource: PreviewSelectionSource = mode === 'workspace' ? 'workspace' : 'ai_preview';
  const selectionPreviewId = mode === 'ai' ? selectedPreview?.id : undefined;
  const currentSteps: (MessageStep | GeneratedStep)[] = mode === 'workspace' ? workspaceMessageSteps : previewSteps;
  const emptyState = mode === 'workspace' ? emptyWorkspace : emptyAI;
  const headline =
    mode === 'workspace'
      ? 'Current flow'
      : selectedPreview?.title ||
        (selectedPreview?.intent === 'troubleshooting'
          ? 'Diagnostics'
          : selectedPreview?.intent === 'generation'
            ? 'AI generated flow'
            : selectedPreview?.intent === 'clarification'
              ? 'AI clarifications'
              : 'AI preview');

  const panelClassName = clsx(
    embedded
      ? 'relative flex h-full w-full min-w-0 min-h-0 flex-col bg-white'
      : 'hidden lg:flex flex-col border-l border-gray-200 bg-white shadow-inner relative min-w-[420px] min-h-0',
    !embedded && (viewStyle === 'swimlane' ? 'lg:basis-[720px]' : 'lg:flex-1'),
  );
  const selectionEnabled = Boolean(onSendSelectionToChat);
  const totalStepsInView = showSlices.length;

  useEffect(() => {
    if (viewStyle === 'swimlane' && !contextOnly && !embedded) {
      setHeaderExpanded(false);
    }
  }, [contextOnly, embedded, viewStyle]);

  useEffect(() => {
    if (viewStyle !== 'list') return;
    if (!focusedMessageId) return;
    const container = listContainerRef.current;
    if (!container) return;
    if (container.closest('[hidden]')) return;
    if (virtualList) {
      const index = filteredSlices.findIndex(({ step }) => step.id === focusedMessageId);
      if (index >= 0) listVirtualizer.scrollToIndex(index, { align: 'auto' });
      return;
    }
    const escapeSelector = (value: string) => {
      if (typeof window === 'undefined') return value;
      const css = (window as unknown as { CSS?: { escape?: (input: string) => string } }).CSS;
      if (css?.escape) return css.escape(value);
      return value.replace(/["\\]/g, '\\$&');
    };
    const selector = `[data-preview-step-id="${escapeSelector(focusedMessageId)}"]`;
    const target = container.querySelector<HTMLElement>(selector);
    if (!target) return;
    target.scrollIntoView({ behavior: scrollBehaviorForMotion(), block: 'center', inline: 'nearest' });
  }, [filteredSlices, focusedMessageId, listVirtualizer, viewStyle, virtualList]);

  useEffect(() => {
    if (!selectedPreview || !onReplaceDraft) return;
    if (mode !== 'ai') return;
    if (selectedPreview.state !== 'new') return;
    if (applyBlockInfo.blocked <= 0) return;
    if (previewFixLoading) return;
    if (autoFixAttemptedRef.current.has(selectedPreview.id)) return;
    if (!isLikelyCustomUpstream(loadCustomSettingsOverrides(user?.id ?? null))) return;
    autoFixAttemptedRef.current.add(selectedPreview.id);
    void handleRunPreviewFix('auto');
  }, [applyBlockInfo.blocked, handleRunPreviewFix, mode, onReplaceDraft, previewFixLoading, selectedPreview]);

  const highlightSet = useMemo(() => {
    if (mode === 'workspace') {
      return highlightedStepIds;
    }
    if (mode === 'ai' && highlightPreviewContext?.previewId && highlightPreviewContext.highlightedStepIds) {
      if (highlightPreviewContext.previewId === selectedPreview?.id) {
        return highlightPreviewContext.highlightedStepIds;
      }
      return undefined;
    }
    return undefined;
  }, [mode, highlightedStepIds, highlightPreviewContext, selectedPreview?.id]);
  const keyPrefix = `${selectionSource}:${selectionPreviewId ?? 'workspace'}:`;
  const selectedStepKeysForPreview = useMemo(() => {
    if (!selectedStepKeys.size) return selectedStepKeys;
    const previewKey = activePreviewKey;
    if (!previewKey) {
      const filtered = Array.from(selectedStepKeys).filter((key) => !key.startsWith('ai_preview:'));
      return filtered.length === selectedStepKeys.size ? selectedStepKeys : new Set(filtered);
    }
    const prefix = `ai_preview:${previewKey}:`;
    const filtered = Array.from(selectedStepKeys).filter(
      (key) => !key.startsWith('ai_preview:') || key.startsWith(prefix),
    );
    return filtered.length === selectedStepKeys.size ? selectedStepKeys : new Set(filtered);
  }, [selectedStepKeys, activePreviewKey]);
  const selectedKeysForCurrentView = useMemo(
    () => Array.from(selectedStepKeysForPreview).filter((key) => key.startsWith(keyPrefix)),
    [selectedStepKeysForPreview, keyPrefix],
  );
  const selectedIndicesSet = useMemo(() => {
    const bucket = new Set<number>();
    selectedKeysForCurrentView.forEach((key) => {
      const indexStr = key.split(':')[2];
      const idx = Number(indexStr);
      if (!Number.isNaN(idx)) bucket.add(idx);
    });
    return bucket;
  }, [selectedKeysForCurrentView]);
  const selectedCount = selectedKeysForCurrentView.length;
  const allStepsSelected = selectionEnabled && totalStepsInView > 0 && selectedIndicesSet.size === totalStepsInView;
  const makeStepKey = (source: PreviewSelectionSource, previewId: string | undefined, index: number) =>
    `${source}:${previewId ?? 'workspace'}:${index}`;
  const toggleStepKey = (key: string) => {
    if (!selectionEnabled) return;
    setSelectedStepKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });
  };
  const clearSelectionForCurrentView = () => {
    if (!selectedKeysForCurrentView.length) return;
    setSelectedStepKeys((prev) => {
      if (!prev.size) return prev;
      const next = new Set(prev);
      selectedKeysForCurrentView.forEach((key) => next.delete(key));
      return next;
    });
  };
  
  const selectAllForCurrentView = () => {
    if (!selectionEnabled || !totalStepsInView) return;
    setSelectedStepKeys((prev) => {
      const next = new Set(prev);
      showSlices.forEach((_, idx) => {
        next.add(makeStepKey(selectionSource, selectionPreviewId, idx));
      });
      return next;
    });
  };

  const handleSendSelection = () => {
    if (!onSendSelectionToChat || !selectedKeysForCurrentView.length) return;
    const indices = Array.from(selectedIndicesSet).sort((a, b) => a - b);
    if (!indices.length) return;
    const items: PreviewSelection['items'] = indices.map((idx) => {
      const rawStep = currentSteps[idx];
      const slice = showSlices[idx];
      const labelText = describeStepLabel(rawStep, slice?.label || rawStep?.id || 'Step');
      const messageId =
        'messageId' in (rawStep as MessageStep)
          ? (rawStep as MessageStep).messageId || rawStep.id
          : rawStep.id;
      return {
        kind: 'message_step' as const,
        source: selectionSource,
        previewId: selectionPreviewId,
        stepUid: (rawStep as Partial<GeneratedStep>).uid || rawStep.id,
        messageId,
        index: idx,
        label: `${idx + 1}. ${labelText}`,
        focusHint: `Explain what happens during "${labelText}" (step ${idx + 1}) and how it links to the surrounding messages.`,
      };
    });
    if (!items.length) return;
    const title =
      selectionSource === 'workspace'
        ? `Showing ${items.length} messages from the current flow`
        : `Showing ${items.length} messages from ${selectedPreview?.title || 'AI Preview'}`;
      const selection: PreviewSelection = {
        id: `${Date.now()}`,
        source: selectionSource,
        previewId: selectionPreviewId,
        title,
        items,
      };
    onSendSelectionToChat(selection);
    clearSelectionForCurrentView();
  };

  const filteredHistory = useMemo(() => {
    if (historyFilter === 'all') return aiPreviews;
    return aiPreviews.filter((entry) => entry.featureTags?.includes(historyFilter));
  }, [aiPreviews, historyFilter]);

  const historyFilterChips: { id: 'all' | PreviewFeatureTag; label: string }[] = [
    { id: 'all', label: 'All' },
    { id: 'steps', label: 'Test case' },
    { id: 'diagnostics', label: 'Diagnostics' },
    { id: 'clarifications', label: 'Clarifications' },
    { id: 'ie_suggestions', label: 'IE Advice' },
  ];

  return (
    <div className={panelClassName}>
      <div className="relative z-10 border-b border-gray-100 bg-white px-3 py-2">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0 flex-1">
            {!contextOnly && <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wide text-gray-400">
              <span>Signaling Preview</span>
              <button
                type="button"
                onClick={() => setHeaderExpanded((prev) => !prev)}
                className="inline-flex items-center gap-1 rounded-full border border-gray-200 bg-white px-2 py-0.5 text-[10px] font-semibold text-gray-600 shadow-sm hover:bg-gray-50"
                title={headerExpanded ? 'Collapse details' : 'Expand details'}
              >
                {headerExpanded ? <ChevronUp className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
                {headerExpanded ? 'Hide' : 'Details'}
              </button>
            </div>}
            <h3 className={clsx('mt-0.5 text-sm font-medium text-gray-900 break-words', !headerExpanded && 'line-clamp-1')}>
              {contextOnly ? 'Signaling flow' : headline}
            </h3>
            {headerExpanded && mode === 'ai' && renderFeatureTags(selectedPreview?.featureTags)}
            {headerExpanded && mode === 'ai' && selectedPreview && isStaleDraft && (
              <div className="mt-2 inline-flex items-center gap-2 rounded-md border border-amber-200 bg-amber-50 px-2 py-1 text-[11px] font-semibold text-amber-800">
                <AlertTriangle size={12} />
                The current flow changed since this draft was added; review it before adding the draft again.
              </div>
            )}
          </div>
          <div className="flex flex-shrink-0 flex-wrap items-center justify-end gap-2">
            {(!embedded || showModeToggle) && <div className="flex rounded-md bg-gray-100 p-0.5 text-xs font-medium text-gray-600">
              <button
                type="button"
                className={clsx(
                  'rounded px-3 py-1 transition-colors',
                  mode === 'workspace' ? 'bg-white text-gray-900 shadow-sm' : 'hover:text-gray-900',
                )}
                onClick={() => onModeChange?.('workspace')}
              >
                Current flow
              </button>
              <button
                type="button"
                className={clsx(
                  'rounded px-3 py-1 transition-colors',
                  mode === 'ai' ? 'bg-white text-gray-900 shadow-sm' : 'hover:text-gray-900',
                )}
                onClick={() => onModeChange?.('ai')}
              >
                AI draft
              </button>
            </div>}
            <div className="flex rounded-md bg-gray-100 p-0.5 text-xs font-medium text-gray-600">
              <button
                type="button"
                className={clsx(
                  'flex items-center gap-1 rounded px-2.5 py-1 transition-colors',
                  viewStyle === 'list' ? 'bg-white text-gray-900 shadow-sm' : 'hover:text-gray-900',
                )}
                onClick={() => setViewStyle('list')}
                title="List view"
              >
                <Rows className="h-3.5 w-3.5" />
                List
              </button>
              <button
                type="button"
                className={clsx(
                  'flex items-center gap-1 rounded px-2.5 py-1 transition-colors',
                  viewStyle === 'swimlane' ? 'bg-white text-gray-900 shadow-sm' : 'hover:text-gray-900',
                )}
                onClick={() => setViewStyle('swimlane')}
                title="Swimlane view"
              >
                <GitBranch className="h-3.5 w-3.5" />
                Swimlane
              </button>
            </div>
          </div>
        </div>
        {headerExpanded && (
          <>
            {!embedded && <p className="mt-1 text-xs text-gray-500">
              {mode === 'workspace'
                ? 'Shows the flow you edit in Build; the preview stays in sync with your changes.'
                : 'Review an AI draft here, then add it to or replace the current flow in Build.'}
            </p>}
        {selectionEnabled && totalStepsInView > 0 && (
          <div className="mt-2 flex flex-wrap items-center gap-2 text-[11px] text-gray-600">
            <button
              type="button"
              onClick={allStepsSelected ? clearSelectionForCurrentView : selectAllForCurrentView}
              className={clsx(
                'rounded-md border px-3 py-1 font-semibold transition-colors',
                allStepsSelected
                  ? 'border-gray-300 bg-gray-100 text-gray-700 hover:bg-gray-200'
                  : 'border-blue-200 bg-blue-50 text-blue-600 hover:bg-blue-100',
              )}
            >
              {allStepsSelected ? 'Clear selection' : 'Select all messages'}
            </button>
            {selectedCount > 0 && !allStepsSelected && <button
              type="button"
              onClick={clearSelectionForCurrentView}
              disabled={!selectedCount}
              className="rounded-md border border-gray-200 px-3 py-1 font-semibold text-gray-600 transition-colors hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-60"
            >
              Clear selection
            </button>}
            <span className={clsx('text-gray-400', !selectedCount && 'sr-only')}>
              Selected {selectedCount}/{totalStepsInView}
            </span>
          </div>
        )}
        {mode === 'ai' && selectedPreview && onApplySequence && (
          <>
            <div className="mt-3 flex items-center justify-between gap-2">
              <span className="text-[11px] font-semibold text-gray-500">Apply mode</span>
              <div className="inline-flex overflow-hidden rounded-md border border-gray-200 bg-white shadow-sm">
                <button
                  type="button"
                  onClick={() => handleApplyModeChange('append')}
                  className={clsx(
                    'px-2 py-1 text-[11px] font-semibold transition-colors',
                    applyWorkspaceMode === 'append'
                      ? 'bg-blue-50 text-blue-700'
                      : 'text-gray-600 hover:bg-gray-50 hover:text-gray-900',
                  )}
                >
                  Append
                </button>
                <button
                  type="button"
                  onClick={() => handleApplyModeChange('replace')}
                  className={clsx(
                    'border-l border-gray-200 px-2 py-1 text-[11px] font-semibold transition-colors',
                    applyWorkspaceMode === 'replace'
                      ? 'bg-red-50 text-red-700'
                      : 'text-gray-600 hover:bg-gray-50 hover:text-gray-900',
                  )}
                >
                  Replace
                </button>
              </div>
            </div>
            {applyWorkspaceMode === 'replace' && (
              <div className="mt-1 text-[11px] text-red-600">
                Replacing will clear the current flow (confirmation required).
              </div>
            )}
            <button
              type="button"
              onClick={() =>
                onApplySequence(selectedPreview.steps, {
                  mode: applyWorkspaceMode,
                  previewId: selectedPreview.id,
                  idxEntry: selectedPreview.idxEntry,
                })
              }
              disabled={!applyBlockInfo.canApply}
              className={clsx(
                'mt-3 inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold text-white shadow transition-colors',
                applyBlockInfo.canApply
                  ? applyWorkspaceMode === 'replace'
                    ? 'bg-red-600 hover:bg-red-700'
                    : isAppliedDraft
                      ? 'bg-purple-600 hover:bg-purple-700'
                      : 'bg-blue-600 hover:bg-blue-700'
                  : 'cursor-not-allowed bg-gray-300 text-gray-600',
              )}
              title={
                !applyBlockInfo.total
                  ? 'No steps available to apply.'
                  : applyBlockInfo.blocked > 0
                    ? `Apply disabled: ${applyBlockInfo.blocked}/${applyBlockInfo.total} steps are not fully valid/applyable (unsupported message_idx, invalid message_key, or context consistency errors).`
                    : applyWorkspaceMode === 'replace'
                  ? 'Replace the current flow with this draft.'
                      : isAppliedDraft
                        ? 'This draft was already added. Applying again will add another copy to the current flow.'
                        : 'Add this draft to the current flow.'
              }
            >
              <ArrowRightCircle size={14} />
              {applyWorkspaceMode === 'replace' ? 'Replace current flow' : isAppliedDraft ? 'Add again to current flow' : 'Add to current flow'}
            </button>
            {applyBlockInfo.blocked > 0 && (
              <p className="mt-2 text-xs text-amber-700">
                Apply is disabled because {applyBlockInfo.blocked}/{applyBlockInfo.total} preview steps are not fully valid/applyable. Ask AI to fix the
                invalid <span className="font-semibold">message_idx/message_key</span> or flow context (e.g., response before request) and retry.
              </p>
            )}
            {applyBlockInfo.blocked > 0 && blockedPreviewSteps.length > 0 && (
              <div className="mt-2 rounded-lg border border-amber-200 bg-amber-50 p-2 text-xs text-amber-900">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1 font-semibold">
                    <AlertTriangle size={14} />
                    Blocked steps
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => handleRunPreviewFix('manual')}
                      className="rounded-md border border-amber-300 bg-white px-2 py-0.5 text-[11px] font-semibold text-amber-800 shadow-sm transition-colors hover:bg-amber-100 disabled:cursor-not-allowed disabled:opacity-60"
                      disabled={blockedPreviewSteps.length === 0 || previewFixLoading || !onReplaceDraft}
                      title="Ask the system to auto-fix these blocked steps (does not use your chat)."
                    >
                      {previewFixLoading && previewFixMode === 'manual' ? (
                        <span className="inline-flex items-center gap-1">
                          <Loader2 className="h-3 w-3 animate-spin" />
                          Fixing...
                        </span>
                      ) : (
                        'Auto-fix now'
                      )}
                    </button>
                    <button
                      type="button"
                      onClick={handleCopyFixPrompt}
                      className="rounded-md border border-amber-300 bg-white px-2 py-0.5 text-[11px] font-semibold text-amber-800 shadow-sm transition-colors hover:bg-amber-100 disabled:cursor-not-allowed disabled:opacity-60"
                      disabled={blockedPreviewSteps.length === 0}
                      title="Copy a ready-to-send prompt asking AI to fix these blocked steps"
                    >
                      {copiedFixPrompt ? 'Copied' : 'Copy fix prompt'}
                    </button>
                  </div>
                </div>
                {previewFixLoading && previewFixMode === 'auto' && (
                  <div className="mt-1 text-[11px] text-amber-700">Auto-fix is running (custom mode only)...</div>
                )}
                {previewFixError && (
                  <div className="mt-1 text-[11px] text-red-700">Auto-fix failed: {previewFixError}</div>
                )}
                {previewFixNotice && !previewFixError && (
                  <div className="mt-1 text-[11px] text-amber-700">{previewFixNotice}</div>
                )}
                <div className="mt-2 space-y-1">
                  {blockedPreviewSteps.slice(0, 8).map(({ index, step, errors }) => (
                    <div key={`blocked-${step.id}-${index}`} className="rounded border border-amber-200 bg-white px-2 py-1">
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px]">
                        <span className="font-semibold">#{index + 1}</span>
                        <span className="font-semibold text-blue-700">{step.protocol}</span>
                        <span className="font-mono text-gray-500">
                          {step.src} → {step.dst}
                        </span>
                        <span className="text-gray-700">{step.label}</span>
                      </div>
                      {errors.length > 0 && (
                        <div className="mt-1 text-[11px] text-amber-700">
                          {errors.slice(0, 3).join('; ')}
                          {errors.length > 3 ? ` (+${errors.length - 3} more)` : ''}
                        </div>
                      )}
                    </div>
                  ))}
                  {blockedPreviewSteps.length > 8 && (
                    <div className="text-[11px] text-amber-700">... and {blockedPreviewSteps.length - 8} more blocked steps</div>
                  )}
                </div>
              </div>
            )}
            {applyBlockInfo.total > 0 && applyBlockInfo.blocked === 0 && selectedPreview.steps.length === 0 && (
              <p className="mt-2 text-xs text-amber-700">No applyable steps were returned for this draft. Retry after fixing preview-only steps.</p>
            )}
          </>
        )}
          </>
        )}
      </div>

      <div
        ref={listContainerRef}
        data-ai-preview-scroll="1"
        className={clsx('relative z-0 flex-1 min-h-0 overflow-y-auto custom-scrollbar', viewStyle === 'swimlane' && 'flex flex-col')}
      >
        {viewStyle === 'list' && !emptyState && totalStepsInView > 0 && (
          <div className="sticky top-0 z-10 border-b border-gray-200 bg-white px-4 py-2">
            <div className="relative">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-400" />
              <input
                type="search"
                value={messageSearch}
                onChange={event => setMessageSearch(event.target.value)}
                aria-label="Search signaling messages"
                placeholder="Search message, protocol, endpoint"
                className="h-9 w-full rounded-md border border-gray-200 bg-white pl-9 pr-9 text-sm text-gray-800 placeholder:text-gray-400 shadow-sm outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-500/10"
              />
              {messageSearch && <button
                type="button"
                onClick={() => setMessageSearch('')}
                aria-label="Clear message search"
                title="Clear search"
                className="absolute right-1 top-1/2 flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded text-gray-500 hover:bg-gray-100 hover:text-gray-800"
              ><X className="h-4 w-4" /></button>}
            </div>
            <div className="mt-1 text-[11px] text-gray-500" aria-live="polite">
              {filteredSlices.length} of {totalStepsInView} messages
            </div>
          </div>
        )}
        <div className={clsx('p-4', viewStyle === 'swimlane' && 'flex min-h-full flex-col')}>
        {emptyState ? (
          <div className="mt-16 rounded-2xl border border-dashed border-gray-200 p-6 text-center text-sm text-gray-500">
            <div className="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-full bg-gray-50 text-gray-400">
              <Activity size={20} />
            </div>
            {mode === 'workspace' ? (
              <p>{contextOnly
                ? 'No case is open. Open a saved signaling flow to review its messages here.'
                : 'The current flow is empty. Add messages in Build to preview them here.'}</p>
            ) : (
              <p>No AI drafts yet. Ask AI to generate a flow and review it here.</p>
            )}
          </div>
        ) : viewStyle === 'swimlane' ? (
          <div className="flex-1 min-h-[500px] rounded-2xl border border-gray-200 bg-white">
            <SignalingDiagram
              steps={diagramSteps}
              focusedStepId={focusedMessageId ?? undefined}
              onFocusChange={onFocusChange}
              useInstanceLanes={mode === 'workspace'}
              density={mode === 'workspace' ? 'default' : 'compact'}
              wheelScrollTarget="panel"
              selectableSteps={selectionEnabled}
              isStepSelected={(_, index) => selectedIndicesSet.has(index)}
              onToggleStepSelect={(_, index) => {
                const key = makeStepKey(selectionSource, selectionPreviewId, index);
                toggleStepKey(key);
              }}
              highlightedStepIds={highlightSet}
            />
          </div>
        ) : filteredSlices.length === 0 ? (
            <div className="border-y border-gray-200 py-10 text-center text-sm text-gray-500">
              <p>{messageSearch.trim() ? `No messages match "${messageSearch.trim()}".` : 'No signaling messages in this preview.'}</p>
              {messageSearch.trim() && <button type="button" onClick={() => setMessageSearch('')} className="mt-2 rounded-md px-2 py-1 text-xs font-semibold text-blue-700 hover:bg-blue-50">Clear search</button>}
            </div>
          ) : <div className={clsx(virtualList ? 'relative border-y border-gray-200' : 'border-y border-gray-200')} style={virtualList ? { height: listVirtualizer.getTotalSize() } : undefined}>
            {visibleSlices.map(({ step, index, row }) => {
              const isFocused = focusedMessageId === step.id;
              const selectionKey = makeStepKey(selectionSource, selectionPreviewId, index);
              const checked = selectedStepKeys.has(selectionKey);
              const highlightActive = Boolean(highlightSet?.has(step.id));
              return (
                <div key={`${step.id}-${index}`} className={clsx('flex items-start gap-2 border-b border-gray-200 last:border-b-0', virtualList && 'pb-3')}
                  data-index={row?.index} ref={row ? listVirtualizer.measureElement : undefined}
                  style={row ? { position: 'absolute', top: row.start - 16, left: 0, width: '100%' } : undefined}>
                  {selectionEnabled && (
                    <input
                      type="checkbox"
                      className="mt-2 h-4 w-4 shrink-0 cursor-pointer accent-blue-600"
                      checked={checked}
                      aria-label={`Select message #${index + 1}`}
                      onChange={() => toggleStepKey(selectionKey)}
                    />
                  )}
                    <button
                      type="button"
                      data-preview-step-id={step.id}
                      onClick={() => onFocusChange(isFocused ? null : step.id)}
                      className={clsx(
                        'min-w-0 flex-1 px-3 py-2.5 text-left transition-colors',
                        isFocused
                        ? 'bg-blue-50/80'
                        : highlightActive
                          ? 'bg-amber-50/80'
                          : 'bg-white hover:bg-gray-50',
                      )}
                    >
                    <div className="mb-1 flex items-center justify-between text-[11px] text-gray-500">
                      <span className="font-normal text-blue-600"><span className="mr-2 font-normal tabular-nums text-gray-400">{index + 1}.</span>{step.protocol}</span>
                      <span className="font-normal text-gray-500">
                        {step.src} → {step.dst}
                      </span>
                    </div>
                    <div className="break-words text-[13px] font-normal leading-normal text-gray-900 [overflow-wrap:anywhere]">{step.label}</div>
                    {step.summary && <div className="text-xs text-gray-500 line-clamp-2">{step.summary}</div>}
                  </button>
                </div>
              );
            })}
          </div>
        }
        </div>

      {mode === 'ai' && selectedPreview?.diagnostics?.length ? (
        <div className="mx-4 mb-4 space-y-2 rounded-xl border border-amber-100 bg-amber-50 p-3 text-xs text-amber-900">
          <h4 className="flex items-center gap-2 text-sm font-semibold">
            <Sparkles size={14} />
            Diagnostics suggestions
          </h4>
          {selectedPreview.diagnostics.map((diag, idx) => (
            <div key={`${diag.issue}-${idx}`} className="rounded-lg border border-amber-200 bg-white p-2 text-amber-900">
              <div className="text-xs font-semibold">{diag.issue || 'Potential issue'}</div>
              {diag.message_ids?.length ? (
                <div className="mt-1 flex flex-wrap gap-1">
                  {diag.message_ids.map((mid) => (
                    <span key={`${mid}-${idx}`} className="rounded-full border border-amber-200 px-1.5 py-0.5 text-[10px] font-semibold">
                      {mid}
                    </span>
                  ))}
                </div>
              ) : null}
              {diag.suggestion && <p className="mt-1 text-[11px] text-amber-700">{diag.suggestion}</p>}
            </div>
          ))}
        </div>
      ) : null}

      {mode === 'ai' && selectedPreview?.clarificationOptions?.length ? (
        <div className="mx-4 mb-4 rounded-xl border border-blue-100 bg-blue-50 p-3 text-xs text-blue-900">
          <h4 className="mb-2 text-sm font-semibold">Details AI wants to confirm</h4>
          <div className="flex flex-wrap gap-2">
            {selectedPreview.clarificationOptions.map((opt) => (
              <span key={opt.id} className="rounded-md border border-blue-200 bg-white px-3 py-1 text-xs font-semibold text-blue-700">
                {opt.label}
              </span>
            ))}
          </div>
        </div>
      ) : null}

      {mode === 'ai' && selectedPreview?.followups?.length ? (
        <div className="mx-4 mb-4 rounded-xl border border-purple-100 bg-purple-50 p-3 text-xs text-purple-900">
          <h4 className="mb-2 text-sm font-semibold">Suggested next steps</h4>
          <div className="space-y-2">
            {selectedPreview.followups.map((item, idx) => (
              <div key={`${item.id || idx}-preview-followup`} className="rounded-lg border border-purple-200 bg-white p-2">
                <div className="flex items-center justify-between text-xs font-semibold text-purple-900">
                  <span>{item.label}</span>
                  {item.action && <span className="rounded-full bg-purple-50 px-2 py-0.5 text-[10px]">{item.action}</span>}
                </div>
                {item.description && <p className="mt-1 text-[11px] text-purple-700">{item.description}</p>}
              </div>
            ))}
          </div>
        </div>
      ) : null}

      {mode === 'ai' && aiPreviews.length > 0 && (
        <div className="border-t border-gray-100 p-4">
          <div className="mb-2 flex items-center justify-between text-xs font-semibold uppercase tracking-wide text-gray-400">
            <div className="flex items-center gap-2">
              <LayoutList size={14} />
              AI history
            </div>
            <div className="flex items-center gap-1 text-[11px] font-semibold text-gray-500">
              {historyFilterChips.map((chip) => (
                <button
                  key={chip.id}
                  type="button"
                  onClick={() => setHistoryFilter(chip.id)}
                  className={clsx(
                    'rounded-md border px-2 py-1 text-xs font-medium transition-colors',
                    historyFilter === chip.id
                      ? 'border-blue-200 bg-blue-50 text-blue-700'
                      : 'border-gray-200 bg-white text-gray-600 hover:bg-gray-50',
                  )}
                >
                  {chip.label}
                </button>
              ))}
            </div>
          </div>
          <div className="space-y-2 max-h-64 overflow-auto pr-1 custom-scrollbar">
            {filteredHistory
              .slice()
              .sort((a, b) => {
                const timeA = new Date(a.createdAt).getTime();
                const timeB = new Date(b.createdAt).getTime();
                return timeB - timeA;
              })
              .map((entry) => {
                const isActive = entry.id === selectedPreview?.id;
                const intentMeta = intentBadge(entry.intent);
                const canAppend = Boolean(onAppendToActiveDraft && activePreviewId);
                const canBranch = Boolean(onBranchDraft);
                const revisionLabel =
                  typeof entry.revision === 'number' && entry.revision > 0 ? `v${entry.revision}` : 'v1';
                const stateLabel = entry.state || (entry.revision && entry.revision > 1 ? 'edited' : 'new');
                const statePalette: Record<string, string> = {
                  new: 'bg-blue-50 text-blue-700 border-blue-200',
                  edited: 'bg-amber-50 text-amber-700 border-amber-200',
                  applied: 'bg-green-50 text-green-700 border-green-200',
                  stale: 'bg-red-50 text-red-700 border-red-200',
                };
                const stateClass = statePalette[stateLabel] || 'bg-gray-50 text-gray-600 border-gray-200';
                return (
                  <div
                    key={entry.id}
                    className={clsx(
                      'w-full rounded-md border transition-colors',
                      isActive
                        ? 'border-blue-400 bg-blue-50/70 text-blue-900'
                        : 'border-gray-200 bg-white text-gray-800 hover:border-blue-200 hover:bg-blue-50/40',
                    )}
                  >
                    <div
                      role="button"
                      tabIndex={0}
                      aria-pressed={isActive}
                      onClick={() => onPreviewSelected?.(entry)}
                      onKeyDown={event => {
                        if (event.key === 'Enter' || event.key === ' ') {
                          event.preventDefault();
                          onPreviewSelected?.(entry);
                        }
                      }}
                      className="block w-full cursor-pointer px-3 pt-2 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-500"
                    >
                    <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-gray-500">
                      <span className={clsx('inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide', intentMeta.bg, intentMeta.text)}>
                        {intentMeta.label}
                      </span>
                      <div className="flex items-center gap-2 text-gray-400">
                        <span className="flex items-center gap-1">
                          <Clock size={10} />
                          {formatTime(entry.createdAt)}
                        </span>
                        {entry.isPending && (
                          <span className="inline-flex items-center gap-1 rounded-full bg-amber-50 px-1.5 py-0.5 text-[10px] font-semibold text-amber-700">
                            <Loader2 className="h-3 w-3 animate-spin" />
                            Syncing
                          </span>
                        )}
                        {!entry.isPending && entry.syncError && (
                          <div className="flex items-center gap-1">
                            <span
                              className="inline-flex items-center gap-1 rounded-full bg-red-50 px-1.5 py-0.5 text-[10px] font-semibold text-red-700"
                              title={entry.syncError}
                            >
                              <AlertTriangle className="h-3 w-3" />
                              Save failed
                            </span>
                          </div>
                        )}
                      </div>
                    </div>
                    <div className="mt-1 flex items-center justify-between text-sm font-semibold text-gray-900">
                      <span className="truncate">{entry.title || 'AI output'}</span>
                      <span className="ml-2 inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] font-semibold text-gray-600">
                        {revisionLabel}
                        {entry.updatedAt ? `· updated ${formatTime(entry.updatedAt)}` : null}
                      </span>
                    </div>
                    <div className="mt-1 flex items-center gap-2 text-[10px]">
                      <span className={clsx('inline-flex items-center gap-1 rounded border px-1.5 py-0.5 font-semibold', stateClass)}>
                        {stateLabel === 'applied'
                          ? 'Applied'
                          : stateLabel === 'edited'
                            ? 'Edited'
                            : stateLabel === 'stale'
                              ? 'Stale'
                              : 'New'}
                      </span>
                    </div>
                    {entry.notes && <div className="text-[11px] text-gray-500 line-clamp-2">{entry.notes}</div>}
                    {renderFeatureTags(entry.featureTags)}
                    <div className="mt-1 flex items-center justify-between text-[10px] text-gray-500">
                      <span>{formatSourceLabel(entry)}</span>
                      {renderAttachmentSummary(entry.attachments)}
                    </div>
                    </div>
                    <div className="flex flex-wrap items-center gap-2 border-t border-gray-100 px-3 py-2 text-[11px]">
                      {!entry.isPending && entry.syncError && onRetryPersist && (
                        <button
                          type="button"
                          className="rounded-md border border-red-200 bg-white/70 px-2 py-0.5 text-[10px] font-semibold text-red-700 hover:bg-white"
                          onClick={() => onRetryPersist(entry)}
                        >
                          Retry
                        </button>
                      )}
                      {onAppendToActiveDraft && (
                        <button
                          type="button"
                          className={clsx(
                            'rounded-md border px-2 py-0.5 font-semibold transition-colors',
                            canAppend
                              ? 'border-gray-200 bg-white text-gray-700 hover:bg-gray-50'
                              : 'border-gray-200 bg-gray-50 text-gray-400 cursor-not-allowed',
                          )}
                          onClick={() => {
                            if (canAppend) onAppendToActiveDraft(entry);
                          }}
                          disabled={!canAppend}
                          title={
                            canAppend
                              ? 'Append these steps to the current draft'
                              : 'Select a draft first to append into'
                          }
                        >
                          Append to current draft
                        </button>
                      )}
                      {onBranchDraft && (
                        <button
                          type="button"
                          className={clsx(
                            'rounded-md border px-2 py-0.5 font-semibold transition-colors',
                            canBranch
                              ? 'border-gray-200 bg-white text-gray-700 hover:bg-gray-50'
                              : 'border-gray-200 bg-gray-50 text-gray-400 cursor-not-allowed',
                          )}
                          onClick={() => {
                            if (canBranch) onBranchDraft(entry);
                          }}
                          disabled={!canBranch}
                          title="Create a copy and continue editing without changing the original"
                        >
                          Branch as new draft
                        </button>
                      )}
                      {onSaveToShelf && (
                        <button
                          type="button"
                          className="rounded-md border border-gray-200 bg-white px-2 py-0.5 font-semibold text-gray-700 hover:bg-gray-50"
                          onClick={() => onSaveToShelf(entry)}
                          title="Save this draft as a procedure in your shelf"
                        >
                          Save to shelf
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
          </div>
        </div>
      )}

      </div>

      {mode === 'workspace' && !contextOnly && (
        <div className="flex items-center gap-2 border-t border-gray-100 px-4 py-2 text-xs text-gray-500">
          <ListChecks size={14} aria-hidden="true" />
          <span>{workspaceSlices.length} messages</span>
        </div>
      )}

      {selectionEnabled && selectedCount > 0 && (
        <div className="sticky bottom-0 z-10 flex items-center justify-between gap-3 border-t border-blue-100 bg-blue-50/95 px-4 py-2 text-sm text-blue-900">
          <span>{selectedCount} {selectedCount === 1 ? 'message' : 'messages'} selected</span>
          <div className="flex gap-2">
            <button
              type="button"
              className="rounded border border-blue-200 bg-transparent px-3 py-1 text-xs font-semibold text-blue-700 hover:bg-white"
              onClick={clearSelectionForCurrentView}
            >
              Cancel
            </button>
            <button
              type="button"
              className="rounded bg-blue-600 px-3 py-1 text-xs font-semibold text-white shadow hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-60"
              onClick={handleSendSelection}
              disabled={!onSendSelectionToChat}
            >
              Send to chat
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

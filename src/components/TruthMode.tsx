import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { retainedVirtualizerOptions } from '../utils/retainedVirtualizer';
import clsx from 'clsx';
import { AlertTriangle, ArrowLeft, ArrowRight, Check, ChevronDown, Clipboard, Database, Filter, RefreshCw, Search, Sparkles, X } from 'lucide-react';
import { useAuth } from '../contexts/useAuth';
import { useConfirm } from '../contexts/useConfirm';
import { loadMessageDetail, loadPendingMessageQueue, prefetchMessageDetails } from '../utils/dataLoader';
import { resolveSpecReference } from '../utils/markdown';
import type { MessageStep, TestStep } from '../types/ie';
import { resolveCaseTruth } from '../utils/caseTruth';
import MessageDocumentation from './MessageDocumentation';
import SpecReferenceLink from './SpecReferenceLink';
import TruthIeDefinitions from './TruthIeDefinitions';
import WorkspaceLoading from './WorkspaceLoading';
import './truth-mode.css';

type StatusTab = 'all' | 'needs_enrich' | 'enriched' | 'rich' | 'unknown';
type SourceFilter = 'all' | 'core' | 'ai' | 'ai_stub' | 'custom';

interface TruthModeProps {
  caseSteps?: TestStep[];
  caseName?: string;
  library: MessageStep[];
  libraryLoading?: boolean;
  libraryError?: string | null;
  onReloadLibrary?: () => Promise<void> | void;
}

const isNeedsEnrichStatus = (status?: string) => status === 'stub' || status === 'stub_invalid';

const normalizeSearchable = (value: unknown) => String(value ?? '').trim().toLowerCase();

const pickDisplayString = (value: unknown): string | undefined => {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed ? trimmed : undefined;
  }
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  return undefined;
};

const describeDocStatus = (status?: MessageStep['docStatus']) => {
  switch (status) {
    case 'stub_invalid':
      return { label: 'Validation needed', tone: 'error' as const };
    case 'stub':
      return { label: 'Needs documentation', tone: 'warning' as const };
    case 'enriched':
      return { label: 'Enriched', tone: 'muted' as const };
    case 'preview_only':
      return { label: 'Preview only', tone: 'muted' as const };
    case 'rich':
      return { label: 'Documented', tone: 'muted' as const };
    default:
      return { label: 'Status unspecified', tone: 'muted' as const };
  }
};

const statusBadgeClassName = (tone: 'success' | 'warning' | 'error' | 'muted') => {
  switch (tone) {
    case 'success':
      return 'border-emerald-200 bg-emerald-50 text-emerald-700';
    case 'warning':
      return 'border-amber-200 bg-amber-50 text-amber-800';
    case 'error':
      return 'border-red-200 bg-red-50 text-red-700';
    default:
      return 'border-gray-200 bg-gray-50 text-gray-700';
  }
};

const matchReasons: Record<ReturnType<typeof resolveCaseTruth>['unresolved'][number]['reason'], string> = {
  unique_identity: 'Unique definition', multiple_identities: 'More than one definition matches this identity.',
  missing_identity_definition: 'No definition for this protocol and message.',
  missing_source_qualified_route: 'No source-qualified definition for this HTTP route.',
  documented_method_mismatch: 'The documented route uses a different HTTP method.',
  documented_transaction_variant_missing: 'This request or response variant is not documented.',
  route_endpoint_mismatch: 'The HTTP route matches, but the NF endpoints do not.',
  incomplete_observation_identity: 'The observation is missing identity details needed for a unique match.',
  documented_endpoint_mismatch: 'The message is documented for different endpoints.',
};

export default function TruthMode({ library, libraryLoading, libraryError, onReloadLibrary, caseSteps = [], caseName }: TruthModeProps) {
  const { token, user } = useAuth();
  const { confirm } = useConfirm();
  const isAdmin = user?.role === 'admin';
  const canWriteLibrary = Boolean(token && isAdmin);
  const isReadOnly = !canWriteLibrary;
  const [pendingLibrary, setPendingLibrary] = useState<MessageStep[]>([]);
  const [pendingLoading, setPendingLoading] = useState(false);
  const [pendingError, setPendingError] = useState<string | null>(null);
  const [searchTerm, setSearchTerm] = useState('');
  const messageSearchRef = useRef<HTMLInputElement>(null);
  const [scope, setScope] = useState<'case' | 'all'>(() => caseSteps.some(step => step.type === 'message') ? 'case' : 'all');
  const [statusTab, setStatusTab] = useState<StatusTab>('all');
  const [protocolFilter, setProtocolFilter] = useState<string>('all');
  const [sourceFilter, setSourceFilter] = useState<SourceFilter>('all');
  useEffect(() => {
    if (!canWriteLibrary) setSourceFilter('all');
  }, [canWriteLibrary]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [mobileDetail, setMobileDetail] = useState(false);
  const [detailReload, setDetailReload] = useState(0);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [enrichState, setEnrichState] = useState<Record<string, { status: 'idle' | 'running' | 'ok' | 'error'; message?: string; log?: string }>>(
    {},
  );
  const [messageKeyDraft, setMessageKeyDraft] = useState<string>('');
  const [isEditingMessageKey, setIsEditingMessageKey] = useState(false);
  const [messageKeyBusy, setMessageKeyBusy] = useState<'validate' | 'save' | null>(null);
  const [messageKeyError, setMessageKeyError] = useState<string | null>(null);
  const [messageKeyNotice, setMessageKeyNotice] = useState<string | null>(null);
  const [messageKeyResolvedId, setMessageKeyResolvedId] = useState<string | null>(null);
  const [aliasBusy, setAliasBusy] = useState<string | null>(null);
  const [aliasNotice, setAliasNotice] = useState<string | null>(null);
  const [aliasError, setAliasError] = useState<string | null>(null);
  const [selectedDetail, setSelectedDetail] = useState<MessageStep | null>(null);
  const [selectedDetailState, setSelectedDetailState] = useState<{ status: 'idle' | 'loading' | 'error'; message?: string; id?: string }>({
    status: 'idle',
  });

  const reloadPending = useCallback(async () => {
    if (!token) {
      setPendingLibrary([]);
      setPendingError(null);
      return;
    }
    setPendingLoading(true);
    try {
      const items = await loadPendingMessageQueue(token);
      setPendingLibrary(items);
      setPendingError(null);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : typeof err === 'string' ? err : 'Failed to load pending queue.';
      setPendingLibrary([]);
      setPendingError(message);
    } finally {
      setPendingLoading(false);
    }
  }, [token]);

  const reloadAll = useCallback(async () => {
    await onReloadLibrary?.();
    await reloadPending();
  }, [onReloadLibrary, reloadPending]);

  useEffect(() => {
    reloadPending();
  }, [reloadPending]);

  const combinedLibrary = useMemo(() => {
    const byId = new Map<string, MessageStep>();
    for (const msg of pendingLibrary) {
      byId.set(msg.id, msg);
    }
    // Truth overrides pending when ids collide.
    for (const msg of library) {
      byId.set(msg.id, msg);
    }
    return Array.from(byId.values());
  }, [library, pendingLibrary]);

  const caseTruth = useMemo(() => resolveCaseTruth(caseSteps, combinedLibrary), [caseSteps, combinedLibrary]);
  const scopedLibrary = useMemo(() => scope === 'case'
    ? combinedLibrary.filter(message => caseTruth.linkedIds.has(message.id)) : combinedLibrary,
  [scope, combinedLibrary, caseTruth]);

  const counts = useMemo(() => {
    let needsEnrich = 0;
    let enriched = 0;
    let rich = 0;
    let unknown = 0;
    for (const msg of scopedLibrary) {
      const status = msg.docStatus;
      if (isNeedsEnrichStatus(status)) {
        needsEnrich += 1;
      } else if (status === 'enriched') {
        enriched += 1;
      } else if (status === 'rich') {
        rich += 1;
      } else unknown += 1;
    }
    return { all: scopedLibrary.length, needsEnrich, enriched, rich, unknown };
  }, [scopedLibrary]);

  const protocolOptions = useMemo(() => {
    const seen = new Set<string>();
    for (const msg of scopedLibrary) {
      const proto = (msg.protocol || '').trim();
      if (proto) seen.add(proto);
    }
    return Array.from(seen).sort((a, b) => a.localeCompare(b));
  }, [scopedLibrary]);

  const filtered = useMemo(() => {
    const term = normalizeSearchable(searchTerm);
    const matchesStatus = (msg: MessageStep) => {
      if (statusTab === 'all') return true;
      if (statusTab === 'needs_enrich') return isNeedsEnrichStatus(msg.docStatus);
      if (statusTab === 'enriched') return msg.docStatus === 'enriched';
      if (statusTab === 'rich') return msg.docStatus === 'rich';
      return !isNeedsEnrichStatus(msg.docStatus) && msg.docStatus !== 'enriched' && msg.docStatus !== 'rich';
    };
    const matchesProtocol = (msg: MessageStep) => protocolFilter === 'all' || msg.protocol === protocolFilter;
    const matchesSource = (msg: MessageStep) => sourceFilter === 'all' || msg.librarySource === sourceFilter;
    const matchesText = (msg: MessageStep) => {
      if (!term) return true;
      const haystack = [
        msg.messageName,
        msg.protocol,
        msg.id,
        msg.messageId,
        msg.source,
        msg.target,
        msg.summary,
        msg.description,
        msg.docStatus,
        msg.librarySource,
      ]
        .filter(Boolean)
        .map(normalizeSearchable)
        .join(' | ');
      return haystack.includes(term);
    };
    const items = scopedLibrary.filter((msg) => matchesStatus(msg) && matchesProtocol(msg) && matchesSource(msg) && matchesText(msg));
    const relevance = (msg: MessageStep) => {
      const name = normalizeSearchable(msg.messageName || '');
      if (name === term) return 0;
      if (name.startsWith(term)) return 1;
      if (name.includes(` ${term}`)) return 2;
      return name.includes(term) ? 3 : 4;
    };
    items.sort((a, b) => {
      if (term) {
        const rank = relevance(a) - relevance(b);
        if (rank) return rank;
      }
      const aNeeds = isNeedsEnrichStatus(a.docStatus) ? 0 : 1;
      const bNeeds = isNeedsEnrichStatus(b.docStatus) ? 0 : 1;
      if (aNeeds !== bNeeds) return aNeeds - bNeeds;
      const ap = (a.protocol || '').localeCompare(b.protocol || '');
      if (ap !== 0) return ap;
      return (a.messageName || '').localeCompare(b.messageName || '');
    });
    return items;
  }, [scopedLibrary, protocolFilter, searchTerm, sourceFilter, statusTab]);

  const messageScrollRef = useRef<HTMLDivElement>(null);
  const backButtonRef = useRef<HTMLButtonElement>(null);
  const navigationFocus = useRef<'back' | 'message' | null>(null);
  const virtualizedMessages = filtered.length > 200;
  const messageVirtualizer = useVirtualizer<HTMLDivElement, HTMLButtonElement>({
    ...retainedVirtualizerOptions,
    count: virtualizedMessages ? filtered.length : 0,
    getScrollElement: () => messageScrollRef.current,
    getItemKey: index => filtered[index].id,
    estimateSize: () => 84,
    overscan: 5,
    initialRect: { width: 400, height: 800 },
  });
  const visibleMessages = virtualizedMessages
    ? messageVirtualizer.getVirtualItems().map(row => ({ msg: filtered[row.index], row }))
    : filtered.map(msg => ({ msg, row: undefined }));

  useEffect(() => {
    if (!filtered.length) {
      setSelectedId(null);
      return;
    }
    if (selectedId && filtered.some((item) => item.id === selectedId)) {
      return;
    }
    setSelectedId(filtered[0].id);
  }, [filtered, selectedId]);

  const selected = useMemo(() => {
    if (!selectedId) return null;
    return filtered.find((item) => item.id === selectedId) || null;
  }, [filtered, selectedId]);

  useEffect(() => {
    if (!navigationFocus.current) return;
    if (window.matchMedia?.('(max-width: 800px)').matches) {
      if (navigationFocus.current === 'back') backButtonRef.current?.focus({ preventScroll: true });
      else messageScrollRef.current?.querySelector<HTMLButtonElement>('[aria-pressed="true"]')?.focus({ preventScroll: true });
    }
    navigationFocus.current = null;
  }, [mobileDetail, selectedId]);

  const openSpecification = useCallback((url: string) => { window.open(url, '_blank', 'noopener,noreferrer'); }, []);

  // Best-effort prefetch: keep browsing/selecting snappy without forcing detail load up front.
  useEffect(() => {
    if (!filtered.length) return;
    prefetchMessageDetails(
      filtered
        .filter((m) => m.librarySource === 'core' || m.librarySource === 'ai')
        .slice(0, 8)
        .map((m) => m.id),
      { max: 8, priority: 'low' },
    );
  }, [filtered]);

  useEffect(() => {
    if (!selectedId || !filtered.length) return;
    const idx = filtered.findIndex((m) => m.id === selectedId);
    if (idx < 0) return;
    const selectedMsg = filtered[idx];
    if (!selectedMsg || (selectedMsg.librarySource !== 'core' && selectedMsg.librarySource !== 'ai')) {
      return;
    }
    const ids = [
      selectedMsg.id,
      ...filtered
        .slice(idx + 1, idx + 6)
        .filter((m) => m.librarySource === 'core' || m.librarySource === 'ai')
        .map((m) => m.id),
    ];
    prefetchMessageDetails(ids, { max: 6, priority: 'high' });
  }, [filtered, selectedId]);

  const selectedForIE = useMemo(() => {
    if (!selected) return null;
    if (selectedDetail && selectedDetail.id === selected.id) return selectedDetail;
    return selected;
  }, [selected, selectedDetail]);

  const reloadSelectedDetail = useCallback(() => setDetailReload(value => value + 1), []);

  const canEditMessageKey = canWriteLibrary && selected?.librarySource !== 'core';

  const buildFallbackMessageKey = useCallback((msg: MessageStep): Record<string, unknown> => {
    const rawId = String(msg.id || '');
    const family = rawId.includes('.') ? rawId.split('.', 1)[0] : undefined;
    const release = rawId.includes('@') ? rawId.split('@').slice(-1)[0] : undefined;
    return {
      family: family || undefined,
      protocol: msg.protocol || undefined,
      message: msg.messageName || undefined,
      type: 'Request',
      from: msg.source || undefined,
      to: msg.target || undefined,
      release: release || undefined,
    };
  }, []);

  useEffect(() => {
    if (!selected) {
      setSelectedDetail(null);
      setSelectedDetailState({ status: 'idle' });
      setMessageKeyDraft('');
      setIsEditingMessageKey(false);
      setMessageKeyBusy(null);
      setMessageKeyError(null);
      setMessageKeyNotice(null);
      setMessageKeyResolvedId(null);
      setAliasBusy(null);
      setAliasNotice(null);
      setAliasError(null);
      return;
    }
    const rawKey = (selected.messageKey || selected.message_key) as unknown;
    const initial = rawKey && typeof rawKey === 'object' && !Array.isArray(rawKey) ? (rawKey as Record<string, unknown>) : buildFallbackMessageKey(selected);
    try {
      setMessageKeyDraft(JSON.stringify(initial, null, 2));
    } catch {
      setMessageKeyDraft('{}');
    }
    setIsEditingMessageKey(false);
    setMessageKeyBusy(null);
    setMessageKeyError(null);
    setMessageKeyNotice(null);
    setMessageKeyResolvedId(null);
    setAliasBusy(null);
    setAliasNotice(null);
    setAliasError(null);
  }, [buildFallbackMessageKey, selected]);

  useEffect(() => {
    setSelectedDetail(null);
    if (!selected) return;
    const hasIEs = Boolean((selected.mandatoryIEs?.length || 0) + (selected.optionalIEs?.length || 0));
    const src = selected.librarySource;
    if (hasIEs || selected.ieLoadState === 'ready' || (src !== 'core' && src !== 'ai')) {
      setSelectedDetailState({ status: 'idle', id: selected.id });
      return;
    }
    let cancelled = false;
    setSelectedDetailState({ status: 'loading', id: selected.id });
    loadMessageDetail(selected.id).then(detail => {
      if (cancelled) return;
      setSelectedDetail(detail);
      setSelectedDetailState({ status: 'idle', id: selected.id });
    }).catch((err: unknown) => {
      if (cancelled) return;
      setSelectedDetailState({ status: 'error', id: selected.id, message: err instanceof Error ? err.message : 'Failed to load message detail.' });
    });
    return () => { cancelled = true; };
  }, [selected, detailReload]);

  const copyToClipboard = useCallback(async (value: string) => {
    if (!value) return;
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(value);
        return true;
      }
    } catch {
      return false;
    }
    return false;
  }, []);

  useEffect(() => {
    if (!copiedId) return;
    const timer = window.setTimeout(() => setCopiedId(null), 2000);
    return () => window.clearTimeout(timer);
  }, [copiedId]);

  const handleEnrich = useCallback(
    async (messageId: string) => {
      if (!messageId) return;
      if (!token) {
        setEnrichState((prev) => ({
          ...prev,
          [messageId]: { status: 'error', message: 'Sign in required to enrich messages.' },
        }));
        return;
      }
      if (!canWriteLibrary) {
        setEnrichState((prev) => ({
          ...prev,
          [messageId]: { status: 'error', message: 'Admin access required to enrich the shared truth library.' },
        }));
        return;
      }
      setEnrichState((prev) => ({ ...prev, [messageId]: { status: 'running' } }));
      try {
        const resp = await fetch('/api/messages/ai/enrich', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ id: messageId }),
        });
        const data: unknown = await resp.json().catch(() => null);
        const payload = data && typeof data === 'object' && !Array.isArray(data) ? (data as Record<string, unknown>) : null;
        if (!resp.ok) {
          const message =
            pickDisplayString(payload?.message) ||
            pickDisplayString(payload?.error) ||
            `HTTP ${resp.status}`;
          throw new Error(message);
        }
        setEnrichState((prev) => ({
          ...prev,
          [messageId]: {
            status: 'ok',
            message: pickDisplayString(payload?.message) || 'Enriched.',
            log: pickDisplayString(payload?.log),
          },
        }));
        await reloadAll();
      } catch (error: unknown) {
        const message =
          typeof error === 'string'
            ? error
            : error instanceof Error
              ? error.message
              : 'Enrich failed.';
        setEnrichState((prev) => ({
          ...prev,
          [messageId]: { status: 'error', message },
        }));
      }
    },
    [canWriteLibrary, reloadAll, token],
  );

  const parseMessageKeyDraft = useCallback((): Record<string, unknown> | null => {
    if (!messageKeyDraft.trim()) return null;
    try {
      const parsed = JSON.parse(messageKeyDraft);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        setMessageKeyError('message_key must be a JSON object.');
        return null;
      }
      return parsed as Record<string, unknown>;
    } catch (err: unknown) {
      setMessageKeyError(err instanceof Error ? err.message : 'Invalid JSON.');
      return null;
    }
  }, [messageKeyDraft]);

  const handleValidateMessageKey = useCallback(async () => {
    setMessageKeyError(null);
    setMessageKeyNotice(null);
    setMessageKeyResolvedId(null);
    const parsed = parseMessageKeyDraft();
    if (!parsed) return;
    setMessageKeyBusy('validate');
    try {
      const res = await fetch('/api/messages/resolve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message_key: parsed }),
      });
      const data: unknown = await res.json().catch(() => null);
      const payload = data && typeof data === 'object' && !Array.isArray(data) ? (data as Record<string, unknown>) : null;
      const resolvedId = typeof payload?.messageId === 'string' ? payload.messageId : null;
      const resolvedKeyRaw = payload?.message_key;
      const resolvedKey =
        resolvedKeyRaw && typeof resolvedKeyRaw === 'object' && !Array.isArray(resolvedKeyRaw)
          ? (resolvedKeyRaw as Record<string, unknown>)
          : null;
      if (resolvedId) {
        setMessageKeyResolvedId(resolvedId);
      }
      if (resolvedKey) {
        setMessageKeyDraft(JSON.stringify(resolvedKey, null, 2));
      }
      if (!res.ok) {
        const errors = Array.isArray(payload?.errors) ? payload?.errors.filter((x): x is string => typeof x === 'string') : [];
        setMessageKeyError(errors.length ? errors.join(' | ') : (pickDisplayString(payload?.message) || `HTTP ${res.status}`));
        return;
      }
      setMessageKeyNotice('message_key looks valid.');
    } catch (err: unknown) {
      setMessageKeyError(err instanceof Error ? err.message : 'Validation failed.');
    } finally {
      setMessageKeyBusy(null);
    }
  }, [parseMessageKeyDraft]);

  const handleSaveMessageKey = useCallback(async () => {
    if (!selected) return;
    if (!token) {
      setMessageKeyError('Sign in required to edit message_key.');
      return;
    }
    if (!canWriteLibrary) {
      setMessageKeyError('Admin access required to edit the shared truth library.');
      return;
    }
    if (!canEditMessageKey) {
      setMessageKeyError('This entry is read-only.');
      return;
    }
    setMessageKeyError(null);
    setMessageKeyNotice(null);
    setMessageKeyResolvedId(null);
    const parsed = parseMessageKeyDraft();
    if (!parsed) return;
    setMessageKeyBusy('save');
    try {
      const res = await fetch('/api/messages/ai/update_key', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ id: selected.id, message_key: parsed }),
      });
      const data: unknown = await res.json().catch(() => null);
      const payload = data && typeof data === 'object' && !Array.isArray(data) ? (data as Record<string, unknown>) : null;
      if (!res.ok) {
        const errors = Array.isArray(payload?.errors) ? payload?.errors.filter((x): x is string => typeof x === 'string') : [];
        setMessageKeyError(errors.length ? errors.join(' | ') : (pickDisplayString(payload?.message) || `HTTP ${res.status}`));
        return;
      }
      const newId = typeof payload?.newId === 'string' ? payload.newId : selected.id;
      const keyRaw = payload?.message_key;
      const savedKey =
        keyRaw && typeof keyRaw === 'object' && !Array.isArray(keyRaw) ? (keyRaw as Record<string, unknown>) : null;
      if (savedKey) {
        setMessageKeyDraft(JSON.stringify(savedKey, null, 2));
      }
      setMessageKeyNotice(newId !== selected.id ? `Saved. Renamed to ${newId}.` : 'Saved.');
      setIsEditingMessageKey(false);
      await reloadAll();
      if (newId && newId !== selectedId) {
        setSelectedId(newId);
      }
    } catch (err: unknown) {
      setMessageKeyError(err instanceof Error ? err.message : 'Save failed.');
    } finally {
      setMessageKeyBusy(null);
    }
  }, [canEditMessageKey, canWriteLibrary, parseMessageKeyDraft, reloadAll, selected, selectedId, token]);

  const handleMigrateMessageIds = useCallback(async () => {
    if (!token) {
      setAliasError('Sign in required to migrate case IDs.');
      return;
    }
    const proceed = await confirm({
      title: 'Migrate message IDs?',
      description:
        'Migrate alias messageIds to canonical IDs across your saved cases and AI previews?\n\nThis does not modify the shared truth library.',
      confirmText: 'Migrate',
      cancelText: 'Cancel',
    });
    if (!proceed) return;

    setAliasError(null);
    setAliasNotice(null);
    setAliasBusy('migrate');
    try {
      const resp = await fetch('/api/migrations/message_ids', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ includePreviews: true }),
      });
      const data: unknown = await resp.json().catch(() => null);
      const payload = data && typeof data === 'object' && !Array.isArray(data) ? (data as Record<string, unknown>) : null;
      if (!resp.ok) {
        const message =
          pickDisplayString(payload?.message) ||
          pickDisplayString(payload?.error) ||
          `HTTP ${resp.status}`;
        throw new Error(message);
      }
      const casesUpdated = typeof payload?.casesUpdated === 'number' ? payload.casesUpdated : 0;
      const previewsUpdated = typeof payload?.previewsUpdated === 'number' ? payload.previewsUpdated : 0;
      const aliasCount = typeof payload?.aliasCount === 'number' ? payload.aliasCount : 0;
      setAliasNotice(`Migration complete: aliases=${aliasCount}, cases updated=${casesUpdated}, previews updated=${previewsUpdated}.`);
    } catch (err: unknown) {
      setAliasError(err instanceof Error ? err.message : 'Migration failed.');
    } finally {
      setAliasBusy(null);
    }
  }, [token, confirm]);

  const handleRemoveAlias = useCallback(
    async (alias: string) => {
      if (!selected) return;
      if (!token) {
        setAliasError('Sign in required to edit aliases.');
        return;
      }
      if (!canWriteLibrary) {
        setAliasError('Admin access required to edit aliases in the shared truth library.');
        return;
      }
      if (!alias) return;
      const proceed = await confirm({
        title: 'Remove alias?',
        description: `Remove alias "${alias}" from message "${selected.id}"?\n\nThis edits the shared truth library.`,
        confirmText: 'Remove',
        cancelText: 'Cancel',
        tone: 'danger',
      });
      if (!proceed) return;

      setAliasError(null);
      setAliasNotice(null);
      setAliasBusy(alias);
      try {
        const resp = await fetch('/api/messages/ai/aliases/remove', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ id: selected.id, alias }),
        });
        const data: unknown = await resp.json().catch(() => null);
        const payload = data && typeof data === 'object' && !Array.isArray(data) ? (data as Record<string, unknown>) : null;
        if (!resp.ok) {
          const message =
            pickDisplayString(payload?.message) ||
            pickDisplayString(payload?.error) ||
            `HTTP ${resp.status}`;
          throw new Error(message);
        }
        const removed = typeof payload?.removed === 'number' ? payload.removed : 0;
        setAliasNotice(removed ? 'Alias removed.' : 'Alias not present (no-op).');
        await reloadAll();
      } catch (err: unknown) {
        setAliasError(err instanceof Error ? err.message : 'Failed to remove alias.');
      } finally {
        setAliasBusy(null);
      }
    },
    [canWriteLibrary, reloadAll, selected, token, confirm],
  );

  const selectedDocStatus = describeDocStatus(selectedForIE?.docStatus);
  const selectedEnrich = selected ? enrichState[selected.id] : undefined;
  const selectedAliases = useMemo(() => {
    if (!selected?.aliases?.length) return [];
    const deduped = Array.from(new Set(selected.aliases.map((x) => String(x || '').trim()).filter(Boolean)));
    return deduped.sort((a, b) => a.localeCompare(b));
  }, [selected?.aliases]);

  const detail = selectedForIE;
  const detailLoading = selectedDetailState.id === selected?.id && selectedDetailState.status === 'loading';
  const detailError = selectedDetailState.id === selected?.id && selectedDetailState.status === 'error';
  const activeFilters = statusTab !== 'all' || sourceFilter !== 'all';
  const resetFilters = () => { setSearchTerm(''); setProtocolFilter('all'); setSourceFilter('all'); setStatusTab('all'); };

  return <div className={clsx('truth-mode', mobileDetail && selected && 'truth-mode--detail')}>
    <aside className="truth-library" aria-label="Truth library">
      <header className="truth-library-heading">
        <div className="truth-library-title"><Database aria-hidden="true" size={16} /><h2>Truth library</h2></div>
        <button type="button" className="truth-icon-button" aria-label="Reload Truth library" title="Reload library"
          disabled={libraryLoading || pendingLoading} onClick={() => void reloadAll()}>
          <RefreshCw size={15} aria-hidden="true" className={libraryLoading || pendingLoading ? 'animate-spin' : ''} />
        </button>
      </header>
      {libraryError && <p className="truth-feedback truth-feedback--error" role="alert">Could not load the library: {libraryError}</p>}
      {pendingError && <p className="truth-feedback truth-feedback--error" role="alert">Could not load pending entries: {pendingError}</p>}
      <div className="truth-library-controls">
        {caseSteps.some(step => step.type === 'message') && <div className="truth-scope" aria-label="Truth scope">
          {(['case', 'all'] as const).map(value => <button key={value} type="button" aria-pressed={scope === value}
            onClick={() => { setScope(value); resetFilters(); setMobileDetail(false); }}>
            {value === 'case' ? 'Current case' : 'All messages'}
          </button>)}
        </div>}
        <div className="truth-search"><Search aria-hidden="true" size={15} />
          <input ref={messageSearchRef} type="search" aria-label="Search messages" placeholder="Search messages…" value={searchTerm} onChange={event => setSearchTerm(event.target.value)} />
          {searchTerm && <button type="button" aria-label="Clear message search" title="Clear message search"
            onClick={() => { setSearchTerm(''); messageSearchRef.current?.focus(); }}><X size={14} aria-hidden="true" /></button>}
        </div>
        <div className="truth-filter-row">
          <select aria-label="Filter by protocol" value={protocolFilter} onChange={event => setProtocolFilter(event.target.value)}>
            <option value="all">All protocols</option>
            {protocolOptions.map(protocol => <option key={protocol} value={protocol}>{protocol}</option>)}
          </select>
          <details className="truth-filter-disclosure">
            <summary className={activeFilters ? 'is-filtered' : ''}><Filter size={13} aria-hidden="true" />Filters{activeFilters && <span className="truth-filter-dot" />}</summary>
            <div className="truth-filter-panel">
              <label>Documentation status<select value={statusTab} onChange={event => setStatusTab(event.target.value as StatusTab)}>
                <option value="all">All statuses ({counts.all})</option>
                <option value="needs_enrich">Needs documentation ({counts.needsEnrich})</option>
                <option value="enriched">Enriched ({counts.enriched})</option>
                <option value="rich">Documented ({counts.rich})</option>
                <option value="unknown">Other / unspecified ({counts.unknown})</option>
              </select></label>
              {canWriteLibrary && <label>Library source<select value={sourceFilter} onChange={event => setSourceFilter(event.target.value as SourceFilter)}>
                <option value="all">All sources</option><option value="core">core</option><option value="ai">ai</option><option value="ai_stub">ai_stub</option><option value="custom">custom</option>
              </select></label>}
            </div>
          </details>
        </div>
        <div className="truth-result-count" aria-live="polite"><span>{(libraryLoading || libraryError) && !library.length ? null : <>{filtered.length}{filtered.length !== scopedLibrary.length ? ` of ${scopedLibrary.length}` : ''} definitions</>}</span>
          {(searchTerm || protocolFilter !== 'all' || activeFilters) && <button type="button" onClick={() => { resetFilters(); messageSearchRef.current?.focus(); }}>Reset</button>}
        </div>
      </div>
      <div ref={messageScrollRef} className="truth-message-list" aria-label="Truth messages">
        {libraryLoading && !library.length ? <WorkspaceLoading label="Loading message library…" /> : !filtered.length ? <div className="truth-empty-list">
          <Search size={20} aria-hidden="true" /><h3>No definitions found</h3>
          <p>{scope === 'case' && !scopedLibrary.length ? 'This case has no uniquely linked definitions. Review the match gaps or browse all messages.' : 'Try another search or reset the filters.'}</p>
          <button type="button" className="truth-button" onClick={() => { resetFilters(); if (!scopedLibrary.length) setScope('all'); }}>{!scopedLibrary.length ? 'Browse all messages' : 'Reset filters'}</button>
        </div> : <div style={virtualizedMessages ? { position: 'relative', height: messageVirtualizer.getTotalSize() } : undefined}>
          {visibleMessages.map(({ msg, row }) => <button key={msg.id} data-index={row?.index} ref={row ? messageVirtualizer.measureElement : undefined}
            style={row ? { position: 'absolute', top: row.start, left: 0 } : undefined} type="button" aria-pressed={msg.id === selectedId}
            className="truth-message" onClick={() => { navigationFocus.current = 'back'; setSelectedId(msg.id); setMobileDetail(true); }}
            onMouseEnter={() => { if (msg.librarySource === 'core' || msg.librarySource === 'ai') prefetchMessageDetails([msg.id], { max: 1, priority: 'high' }); }}
            onFocus={() => { if (msg.librarySource === 'core' || msg.librarySource === 'ai') prefetchMessageDetails([msg.id], { max: 1, priority: 'high' }); }}>
            <span className="truth-message-name">{msg.messageName || msg.id}<ArrowRight size={14} aria-hidden="true" /></span>
            <span className="truth-message-meta"><span>{msg.protocol || 'Unknown'}</span><span>{msg.source || 'Unknown'} → {msg.target || 'Unknown'}</span></span>
            {isNeedsEnrichStatus(msg.docStatus) && <span className="truth-message-warning">{describeDocStatus(msg.docStatus).label}</span>}
          </button>)}
        </div>}
      </div>
      {scope === 'case' && !(libraryLoading && !library.length) && <footer className="truth-case-context">
        <p title={caseName}>{caseTruth.linkedIds.size} linked definitions <span>· {caseTruth.linkedOccurrences} observations</span></p>
        {caseTruth.unresolved.length > 0 && <details className="truth-match-gaps">
          <summary><AlertTriangle size={13} aria-hidden="true" /><span>{caseTruth.unresolved.reduce((total, item) => total + item.count, 0)} observations · no unique match</span><ChevronDown size={13} aria-hidden="true" /></summary>
          <div className="truth-match-gap-list"><p>These observations have no unique Truth match.</p>
            {caseTruth.unresolved.map(({ step, count, reason }) => <div key={step.id} className="truth-match-gap">
              <div><strong>{step.messageName}</strong><span>×{count}</span></div>
              <p>{step.protocol} · {step.source} → {step.target}</p><p>{matchReasons[reason]}</p>
            </div>)}
          </div>
        </details>}
      </footer>}
    </aside>
    <main className="truth-detail" aria-label="Message definition">
      {!selected || !detail ? <div className="truth-empty-detail"><Database size={24} aria-hidden="true" /><p>{libraryLoading ? 'Loading Truth library…' : 'Select a message to read its definition.'}</p></div> : <div className="truth-detail-scroll" key={selected.id}>
        <div className="truth-detail-inner">
          <button ref={backButtonRef} type="button" className="truth-back" onClick={() => { navigationFocus.current = 'message'; setMobileDetail(false); }}><ArrowLeft size={15} aria-hidden="true" />Back to messages</button>
          <header className="truth-detail-heading">
            <div className="truth-detail-eyebrow"><span className="truth-protocol">{detail.protocol || 'Unknown protocol'}</span><span>{detail.source || 'Unknown'}<ArrowRight size={13} aria-hidden="true" />{detail.target || 'Unknown'}</span></div>
            <h2>{detail.messageName || detail.id}</h2>
            <div className="truth-detail-meta"><ProcedureUsageBadge truthRef={detail.id} /></div>
          </header>
          <MessageDocumentation message={detail} onOpenSpec={openSpecification} secondaryCollapsed />
          {!(detail.summary || detail.steps || detail.description || detail.messageFacts) && <p className="truth-empty-inline">No message documentation is available.</p>}
          {Array.isArray(detail.doc?.sources) && detail.doc.sources.length > 0 && <details className="truth-source-details">
            <summary>Additional sources <span className="truth-count">{detail.doc.sources.length}</span></summary>
            <ul>{detail.doc.sources.map((source, index) => {
              if (!source || typeof source !== 'object') return <li key={index}>{String(source)}</li>;
              const record = source as Record<string, unknown>;
              const reference = resolveSpecReference(record);
              return <li key={index}>{reference ? <SpecReferenceLink reference={reference} onOpen={openSpecification} compact /> : <span>{[record.ts, record.section || record.clause, record.version, record.release].filter(Boolean).join(' · ') || JSON.stringify(source)}</span>}
                {[record.clause_title, record.reference_scope, record.kind].filter(Boolean).length > 0 && <p>{[record.clause_title, record.reference_scope, record.kind].filter(Boolean).join(' · ')}</p>}</li>;
            })}</ul>
          </details>}
          {detailLoading ? <section className="truth-definition-loading" role="status"><RefreshCw size={15} className="animate-spin" aria-hidden="true" />Loading IE definitions…</section> : detailError ? <section className="truth-feedback truth-feedback--error" role="alert">
            <p>Could not load IE definitions. {selectedDetailState.message}</p><button type="button" className="truth-button" onClick={reloadSelectedDetail}>Retry</button>
          </section> : <TruthIeDefinitions mandatoryIEs={detail.mandatoryIEs || []} optionalIEs={detail.optionalIEs || []} primaryRef={detail.primary_ref} onOpenSpec={openSpecification} />}
          {Array.isArray(detail.doc?.validation_errors) && detail.doc.validation_errors.length > 0 && <section className="truth-feedback truth-feedback--warning">
            <h3>Validation issues</h3><ul>{detail.doc.validation_errors.map(error => <li key={error}>{error}</li>)}</ul>
          </section>}
          {canWriteLibrary && <details className="truth-maintenance" key={`${selected.id}-tools`}>
            <summary><ChevronDown size={14} aria-hidden="true" />Library details &amp; tools<span>Identity, aliases, raw record</span></summary>
            <div className="truth-maintenance-body">
              <div className="truth-detail-identity"><code>{detail.id}</code><button type="button" className="truth-icon-button" title="Copy message ID" aria-label={copiedId === detail.id ? 'Message ID copied' : 'Copy message ID'}
                onClick={async () => { if (await copyToClipboard(detail.id)) setCopiedId(detail.id); }}>{copiedId === detail.id ? <Check size={14} /> : <Clipboard size={14} />}</button></div>
              <div className="truth-detail-meta"><span className={clsx('truth-status', statusBadgeClassName(selectedDocStatus.tone))}
                title="Library documentation status; not a completeness or verification assessment.">{selectedDocStatus.label}</span>
                <span>Source: {detail.librarySource || 'unspecified'}</span><span>{isReadOnly ? 'Read-only' : canEditMessageKey ? 'Editable entry' : 'Read-only entry'}</span>
              </div>
              <div className="truth-maintenance-actions"><button type="button" className="truth-button" onClick={handleMigrateMessageIds} disabled={!token || aliasBusy === 'migrate'} title="Migrate alias IDs in your saved cases and previews">
                <Sparkles size={14} aria-hidden="true" />{aliasBusy === 'migrate' ? 'Migrating…' : 'Migrate saved IDs'}</button>
                {isNeedsEnrichStatus(selected.docStatus) && <button type="button" className="truth-button" disabled={!canWriteLibrary || selectedEnrich?.status === 'running'} onClick={() => void handleEnrich(selected.id)}><Sparkles size={14} aria-hidden="true" />Enrich documentation</button>}
              </div>
              {aliasNotice && <p role="status" className="truth-feedback">{aliasNotice}</p>}
              {aliasError && <p role="alert" className="truth-feedback truth-feedback--error">{aliasError}</p>}
              {selectedEnrich && selectedEnrich.status !== 'idle' && <p role="status" className="truth-feedback">Enrichment: {selectedEnrich.status}. {selectedEnrich.message} {selectedEnrich.log}</p>}
                <div className="rounded-lg border border-gray-200 bg-white">
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-gray-100 px-4 py-3">
                    <div className="text-sm font-semibold text-gray-900">message_key</div>
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() => setIsEditingMessageKey((prev) => !prev)}
                        disabled={!canEditMessageKey}
                        className="rounded-md border border-gray-200 bg-white px-2 py-1 text-xs font-semibold text-gray-700 hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-60"
                        title={
                          canEditMessageKey
                            ? 'Edit message_key JSON.'
                            : !token
                              ? 'Sign in as an admin to edit AI/custom entries.'
                              : selected?.librarySource === 'core'
                                ? 'Core library entries are read-only.'
                                : 'Admin access required to edit AI/custom entries.'
                        }
                      >
                        {isEditingMessageKey ? 'Cancel' : 'Edit'}
                      </button>
                      <button
                        type="button"
                        onClick={handleValidateMessageKey}
                        disabled={!messageKeyDraft.trim() || messageKeyBusy !== null}
                        className="rounded-md border border-blue-200 bg-blue-600 px-2 py-1 text-xs font-semibold text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-60"
                      >
                        {messageKeyBusy === 'validate' ? 'Validating…' : 'Validate'}
                      </button>
                      <button
                        type="button"
                        onClick={handleSaveMessageKey}
                        disabled={!canEditMessageKey || !messageKeyDraft.trim() || messageKeyBusy !== null}
                        className={clsx(
                          'rounded-md px-2 py-1 text-xs font-semibold text-white disabled:cursor-not-allowed disabled:opacity-60',
                          canEditMessageKey ? 'bg-emerald-600 hover:bg-emerald-700' : 'bg-gray-300 text-gray-600',
                        )}
                        title={
                          canEditMessageKey
                            ? 'Save message_key back to the AI/custom library.'
                            : !token
                              ? 'Sign in as an admin to save changes.'
                              : !canWriteLibrary
                                ? 'Admin access required.'
                                : 'Read-only.'
                        }
                      >
                        {messageKeyBusy === 'save' ? 'Saving…' : 'Save'}
                      </button>
                    </div>
                  </div>
                  <div className="space-y-2 p-4">
                    {isEditingMessageKey ? (
                      <textarea
                        value={messageKeyDraft}
                        onChange={(event) => setMessageKeyDraft(event.target.value)}
                        aria-label="Message key JSON"
                        className="h-44 w-full rounded-md border border-gray-200 bg-white px-3 py-2 font-mono text-xs text-gray-800 shadow-sm outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-500/10"
                        spellCheck={false}
                      />
                    ) : (
                      <pre className="max-h-44 overflow-auto rounded-md border border-gray-200 bg-gray-50 p-3 text-xs text-gray-700">
                        {messageKeyDraft || 'No message_key available.'}
                      </pre>
                    )}
                    {messageKeyResolvedId && (
                      <div className="text-[11px] text-gray-600">
                        Resolved messageId: <span className="font-mono">{messageKeyResolvedId}</span>
                      </div>
                    )}
                    {messageKeyNotice && <div className="text-[11px] text-emerald-700">{messageKeyNotice}</div>}
                    {messageKeyError && <div className="text-[11px] text-red-700">{messageKeyError}</div>}
                    {!canEditMessageKey && selected?.librarySource === 'core' && (
                      <div className="text-[11px] text-gray-500">Core library entries are read-only.</div>
                    )}
                  </div>
                </div>

                <div className="rounded-lg border border-gray-200 bg-white">
                  <div className="flex items-center justify-between border-b border-gray-100 px-4 py-3">
                    <div className="text-sm font-semibold text-gray-900">Aliases</div>
                    <div className="text-[11px] font-semibold text-gray-500">{selectedAliases.length}</div>
                  </div>
                  {selectedAliases.length > 0 && (
                    <div className="space-y-2 p-4">
                        {selectedAliases.map((alias) => (
                          <div
                            key={alias}
                            className="flex items-center justify-between gap-2 rounded-md border border-gray-200 bg-white px-3 py-2"
                          >
                            <div className="min-w-0 break-all font-mono text-[11px] text-gray-800">{alias}</div>
                            <div className="flex shrink-0 items-center gap-2">
                              <button
                                type="button"
                                onClick={() => copyToClipboard(alias)}
                                className="inline-flex items-center gap-1 rounded-md border border-gray-200 bg-white px-2 py-1 text-[11px] font-semibold text-gray-700 hover:bg-gray-50"
                                title="Copy alias"
                              >
                                <Clipboard className="h-3.5 w-3.5" />
                                Copy
                              </button>
                              <button
                                type="button"
                                onClick={() => handleRemoveAlias(alias)}
                                disabled={!canEditMessageKey || aliasBusy !== null}
                                className="rounded-md border border-gray-200 bg-white px-2 py-1 text-[11px] font-semibold text-gray-700 hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-60"
                                title={
                                  canEditMessageKey
                                    ? 'Migrate saved case IDs before removing this alias.'
                                    : !token
                                      ? 'Sign in as an admin to edit aliases.'
                                      : !canWriteLibrary
                                        ? 'Admin access required.'
                                        : 'Read-only.'
                                }
                              >
                                {aliasBusy === alias ? 'Removing…' : 'Remove'}
                              </button>
                            </div>
                          </div>
                        ))}
                    </div>
                  )}
                </div>


              <details className="truth-raw"><summary>Raw record</summary><pre>{JSON.stringify(detail, null, 2)}</pre></details>
            </div>
          </details>}
        </div>
      </div>}
    </main>
  </div>;
}

function ProcedureUsageBadge({ truthRef }: { truthRef: string }) {
  const [procs, setProcs] = useState<Array<{ procedure_name: string }>>([]);
  useEffect(() => {
    setProcs([]);
    if (!truthRef) return;
    let cancelled = false;
    fetch(`/api/procedures/by-truth/${encodeURIComponent(truthRef)}`).then(r => r.ok ? r.json() : []).then(data => { if (!cancelled && Array.isArray(data)) setProcs(data); }).catch(() => {});
    return () => { cancelled = true; };
  }, [truthRef]);
  if (!procs.length) return null;
  return (
    <span className="truth-procedures">
      Used in {procs.map(p => p.procedure_name).join(', ')}
    </span>
  );
}

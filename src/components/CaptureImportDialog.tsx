import WorkspaceDialog from './WorkspaceDialog';
import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ArrowDown, ArrowLeft, ArrowRightLeft, ArrowUp, Copy, Download, Loader2, Upload, X } from 'lucide-react';
import { useAuth } from '../contexts/useAuth';
import type { IENode } from '../types/ie';
import {
  captureImportJson, CaptureImportConnectionError, CaptureImportRequestError, downloadCaptureAnalysis, forgetPendingCapture, newCaptureImportId,
  radioBearerLabel, readPendingCapture, rememberPendingCapture, type CaptureImportDraft, type CaptureImportJob,
  type CaptureImportMessage, type CaptureImportPage, type RetainedCaptureSelection, type SctpAssociation,
  type CaptureSession, type CaptureSessionOutcome, type CaptureSessionPage, type CaptureSessionResult, type FxtSessionOutcome,
} from '../utils/captureImport';
import { loadPreviewMode } from '../utils/workspaceModules';
import IERenderer from './ie-renderer/IERenderer';
import { desktopEnvironment } from '../utils/desktopEnvironment';
import { Button as GlassButton } from 'glisse';

type Capabilities = { available: boolean; reason?: string; maxBytes: number; maxParts?: number; descriptionScopeLimit?: number;
  analysisProfiles?: Array<{ id: string; label: string }> };
type CaptureReview = { steps: CaptureImportDraft['steps']; focusId: string; exchangeIds: string[]; transactionSize?: number; fieldId?: string };
type ListResult = { url: string; page: CaptureImportPage; error?: never } | { url: string; error: string; page?: never };

const PreviewMode = lazy(loadPreviewMode);
const BUTTON = 'rounded-md border border-gray-300 px-3 py-1.5 text-xs font-medium text-gray-700 hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-50 focus-visible:ring-2 focus-visible:ring-blue-500';
const PRIMARY = 'inline-flex items-center gap-2 rounded-md bg-blue-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-50 focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-2';
const MESSAGE_LINK = 'text-left text-blue-700 hover:underline focus-visible:ring-2 focus-visible:ring-blue-500';
const IMS_OUTCOMES: Record<Exclude<CaptureSessionOutcome, FxtSessionOutcome>, string> = {
  connected: 'Connected', released: 'Normally released', rejected: 'Rejected',
  cancelled: 'Cancelled', challenged: 'Authentication challenge', partial: 'Partial capture',
};
const FXT_OUTCOMES: Record<FxtSessionOutcome, string> = {
  success: 'Success', failure: 'Failure', late: 'Late', timeout: 'Timeout', incomplete: 'Incomplete',
};
const SESSION_OUTCOMES = { ...IMS_OUTCOMES, ...FXT_OUTCOMES };
function requireReady(job: CaptureImportJob) {
  if (job.state !== 'ready') throw new Error(job.error || 'This capture is unavailable for review.');
}

function isDecoding(job: CaptureImportJob | null) {
  return job?.state === 'queued' || job?.state === 'decoding';
}

async function readCaptureTask(id: string, token: string, signal: AbortSignal) {
  const url = `/api/capture-imports/${id}`;
  try {
    return await captureImportJson<CaptureImportJob>(url, token, { signal });
  } catch (cause) {
    if (!(cause instanceof CaptureImportConnectionError) || signal.aborted) throw cause;
    return captureImportJson<CaptureImportJob>(url, token, { signal });
  }
}

function frameLabel({ frames, frameCount }: { frames: number[]; frameCount: number }) {
  const omitted = frameCount - frames.length;
  return frames.join(', ') + (omitted > 0 ? ` +${omitted}` : '');
}

function associationLabel(association: SctpAssociation) {
  return [`SCTP association ${association.index}`, association.section && `section ${association.section}`,
    association.interfaceId && `interface ${association.interfaceId}`].filter(Boolean).join(' · ');
}

function captureTime(epoch: string) {
  const date = new Date(Number(epoch) * 1000);
  return Number.isNaN(date.valueOf()) ? epoch : date.toISOString().replace('T', ' ').slice(0, 23) + ' UTC';
}

async function readCaptureConfig(file: File, label: string) {
  const bytes = await file.arrayBuffer();
  try {
    return { filename: file.name, text: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes) };
  } catch {
    throw new Error(`${label} must use UTF-8 text.`);
  }
}

export default function CaptureImportDialog({ open = true, onExited, onClose, onImport, source, savedCaseId }: {
  open?: boolean;
  onExited?: () => void;
  onClose: () => void;
  onImport: (draft: CaptureImportDraft, describe?: boolean) => boolean | Promise<boolean>;
  source?: RetainedCaptureSelection;
  savedCaseId?: number | null;
}) {
  const { token, user } = useAuth();
  const owner = user?.id;
  const [restored] = useState(() => source ? null : readPendingCapture(owner));
  const [taskId, setTaskId] = useState(restored?.id ?? '');
  const [capabilities, setCapabilities] = useState<Capabilities | null>(null);
  const [files, setFiles] = useState<File[]>([]);
  const [draggingCapture, setDraggingCapture] = useState(false);
  const captureInput = useRef<HTMLInputElement>(null);
  const windowsStudio = Boolean(desktopEnvironment()?.openFileMenu);
  const file = files[0];
  const [mappingFile, setMappingFile] = useState<File | null>(null);
  const mappingInput = useRef<HTMLInputElement | null>(null);
  const [fxtFile, setFxtFile] = useState<File | null>(null);
  const [analysisProfile, setAnalysisProfile] = useState('');
  const [ftpControlPort, setFtpControlPort] = useState('');
  const fxtInput = useRef<HTMLInputElement | null>(null);
  const [job, setJob] = useState<CaptureImportJob | null>(null);
  const [mcpAccess, setMcpAccess] = useState<'idle' | 'working' | 'copied'>('idle');
  const [listed, setListed] = useState<ListResult | null>(null);
  const [selected, setSelected] = useState(() => new Set(restored?.selected ?? []));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [statusUnknown, setStatusUnknown] = useState(false);
  const [query, setQuery] = useState('');
  const [protocol, setProtocol] = useState('');
  const [ftpStream, setFtpStream] = useState('');
  const [ranUeId, setRanUeId] = useState('');
  const [amfUeId, setAmfUeId] = useState('');
  const [association, setAssociation] = useState<SctpAssociation | null>(null);
  const [radioUeId, setRadioUeId] = useState('');
  const [radioDirection, setRadioDirection] = useState('');
  const [radioBearerType, setRadioBearerType] = useState('');
  const [radioBearerId, setRadioBearerId] = useState('');
  const [radioScope, setRadioScope] = useState('');
  const [page, setPage] = useState(0);
  const [view, setView] = useState<'messages' | 'sessions'>('messages');
  const [templateFilter, setTemplateFilter] = useState('');
  const [sessionKind, setSessionKind] = useState<'sip' | 'fxt'>('sip');
  const [templateOutcomeFilter, setTemplateOutcomeFilter] = useState(true);
  const [captureSession, setCaptureSession] = useState<CaptureSession | null>(null);
  const [scopedQuery, setScopedQuery] = useState('');
  const [scopedPage, setScopedPage] = useState(0);
  const [sessionQuery, setSessionQuery] = useState('');
  const [sessionOutcome, setSessionOutcome] = useState('');
  const [sessionPage, setSessionPage] = useState(0);
  const [sessionList, setSessionList] = useState<{ url: string; data?: CaptureSessionPage; error?: string } | null>(null);
  const [listRetry, setListRetry] = useState(0);
  const [detail, setDetail] = useState<{ message: CaptureImportMessage; fields: IENode[] } | null>(null);
  const [detailBusy, setDetailBusy] = useState(false);
  const [review, setReview] = useState<CaptureReview | null>(null);
  const [nearby, setNearby] = useState(false);
  const [retry, setRetry] = useState(0);
  const session = useRef(token);
  const abort = useRef<AbortController | null>(null);
  const taskAction = useRef<AbortController | null>(null);
  const detailGeneration = useRef(0);
  const previewTrigger = useRef<HTMLButtonElement | null>(null);
  const backToMessages = useRef<HTMLButtonElement | null>(null);
  const listScroll = useRef<HTMLDivElement | null>(null);
  const included = useMemo(() => new Set(source?.includedMessageIds ?? []), [source]);
  const ready = job?.state === 'ready';
  const filter = (captureSession ? scopedQuery : query).trim();
  const messagePage = captureSession ? scopedPage : page;
  const setMessagePage = captureSession ? setScopedPage : setPage;
  const parameters = new URLSearchParams();
  if (filter) parameters.set('q', filter);
  if (captureSession) parameters.set('sessionId', captureSession.id);
  else if (protocol) parameters.set('protocol', protocol);
  if (!captureSession && protocol === 'FTP' && ftpStream) parameters.set('ftpStream', ftpStream);
  if (!captureSession && templateFilter) parameters.set('template', templateFilter);
  const ngapFiltered = !captureSession && (protocol === 'NGAP' || protocol === 'NAS-5GS');
  if (ngapFiltered) {
    if (ranUeId.trim()) parameters.set('ranUeId', ranUeId.trim());
    if (amfUeId.trim()) parameters.set('amfUeId', amfUeId.trim());
    if (association) parameters.set('sctpScope', association.scope);
  }
  const radioFiltered = !captureSession && (protocol === 'RLC' || protocol === 'PDCP');
  if (radioFiltered) {
    for (const [key, value] of Object.entries({ radioUeId, radioDirection, radioBearerType, radioBearerId, radioScope })) {
      if (value) parameters.set(key, value);
    }
  }
  const filters = parameters.toString();
  parameters.set('page', String(messagePage));
  const pageUrl = ready && view === 'messages' ? `/api/capture-imports/${job.id}/messages?${parameters}` : '';
  const sessionParameters = new URLSearchParams({ page: String(sessionPage), q: sessionQuery.trim(), outcome: sessionOutcome });
  if (sessionKind === 'fxt') {
    sessionParameters.set('kind', 'fxt');
    if (templateOutcomeFilter) sessionParameters.set('templateFilter', '1');
  }
  if (source?.focusMessageId) sessionParameters.set('focus', source.focusMessageId);
  if (source && savedCaseId) sessionParameters.set('caseId', String(savedCaseId));
  if (source?.caseRevision) sessionParameters.set('caseRevision', String(source.caseRevision));
  if (source?.decodeRevision) sessionParameters.set('decodeRevision', source.decodeRevision);
  const sessionUrl = ready && view === 'sessions' ? `/api/capture-imports/${job.id}/sessions?${sessionParameters}` : '';
  const sessionResult = sessionList?.url === sessionUrl ? sessionList : null;
  const listResult = listed?.url === pageUrl ? listed : null;
  const loadingList = ready && !listResult;
  const visible = listResult?.page?.messages ?? [];
  const total = listResult?.page?.matchedCount ?? 0;
  const pageCount = listResult?.page ? Math.ceil(total / listResult.page.pageSize) : 0;
  const retryDecode = job?.state === 'failed' && Boolean(job.sha256);
  const needsFile = !ready && !statusUnknown && !isDecoding(job) && !retryDecode;

  const closePreview = () => {
    setReview(null);
  };
  const clearMessageFilters = () => {
    setCaptureSession(null);
    setView('messages');
    setQuery('');
    setProtocol('');
    setFtpStream('');
    setTemplateFilter('');
    setRanUeId('');
    setAmfUeId('');
    setAssociation(null);
    setRadioUeId('');
    setRadioDirection('');
    setRadioBearerType('');
    setRadioBearerId('');
    setRadioScope('');
    setPage(0);
  };
  const requestClose = () => { if (!busy || !ready) onClose(); };
  const handleEscape = () => {
    if (busy && ready) return;
    if (review) closePreview();
    else requestClose();
  };

  const completeTask = (id: string) => {
    forgetPendingCapture(owner, id);
    setTaskId('');
  };

  const followTask = async (next: CaptureImportJob, signal: AbortSignal) => {
    if (!token) return;
    while (!signal.aborted) {
      setJob(next);
      if (!isDecoding(next)) {
        if (next.state === 'failed') setError(next.error || 'Decoding failed.');
        if (next.state === 'awaiting_upload' && next.error) setError(next.error);
        if (next.state === 'cancelled') completeTask(next.id);
        return;
      }
      await new Promise(resolve => window.setTimeout(resolve, 650));
      if (!signal.aborted) {
        next = await readCaptureTask(next.id, token, signal);
      }
    }
  };

  const runTask = async (action: (signal: AbortSignal) => Promise<void>) => {
    const controller = new AbortController();
    taskAction.current?.abort();
    taskAction.current = controller;
    setBusy(true);
    setError('');
    setStatusUnknown(false);
    try {
      await action(controller.signal);
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (cause instanceof CaptureImportConnectionError) {
        setStatusUnknown(true);
        setError('The import status could not be confirmed. Use Check import status to continue.');
      } else {
        setError(cause instanceof Error ? cause.message : 'Capture import failed.');
      }
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  };

  const checkTask = (id: string) => {
    if (!token) return;
    return runTask(async signal => {
      try {
        const next = await readCaptureTask(id, token, signal);
        await followTask(next, signal);
      } catch (cause) {
        if (cause instanceof CaptureImportRequestError && cause.status === 404 && !signal.aborted) {
          setJob(null);
          setError('Upload incomplete. Select the capture file again.');
          return;
        }
        throw cause;
      }
    });
  };

  useEffect(() => {
    if (!token || session.current !== token) { onClose(); onExited?.(); return; }
    if (!open) return;
    const controller = new AbortController();
    abort.current = controller;
    const signal = controller.signal;
    setError('');
    if (source) {
      setBusy(true);
      void (async () => {
        try {
          const retained = await captureImportJson<CaptureImportJob>(
            `/api/capture-imports/${source.assetId}`, token, { signal });
          if (retained.sha256 !== source.pcapSha256) throw new Error('The saved capture revision no longer matches this Case.');
          requireReady(retained);
          if (signal.aborted) return;
          setJob(retained);
        } catch (cause) {
          if (!signal.aborted) setError(cause instanceof Error ? cause.message : 'Capture unavailable.');
        } finally {
          if (!signal.aborted) setBusy(false);
        }
      })();
    } else {
      void captureImportJson<Capabilities>('/api/capture-imports/capabilities', token, { signal })
        .then(data => { if (!signal.aborted) setCapabilities(data); })
        .catch(cause => { if (!signal.aborted) setError(cause.message || 'Capture decoder unavailable.'); });
      if (restored) void checkTask(restored.id);
    }
    return () => {
      controller.abort();
      taskAction.current?.abort();
    };
    // Closing or changing accounts invalidates the in-flight requests.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token, source, retry, open]);

  useEffect(() => {
    if (!source && taskId && session.current === token && readPendingCapture(owner)?.id === taskId) {
      rememberPendingCapture(owner, { id: taskId, selected: [...selected] });
    }
  }, [owner, selected, source, taskId, token]);

  useEffect(() => {
    if (!pageUrl || !token || session.current !== token) return;
    const controller = new AbortController();
    const { signal } = controller;
    detailGeneration.current += 1;
    setDetail(null);
    setDetailBusy(false);
    if (listScroll.current) listScroll.current.scrollTop = 0;
    void captureImportJson<CaptureImportPage>(pageUrl, token, { signal })
      .then(result => { if (!signal.aborted) setListed({ url: pageUrl, page: result }); })
      .catch(cause => {
        if (!signal.aborted) setListed({ url: pageUrl, error: cause instanceof Error ? cause.message : 'Messages unavailable.' });
      });
    return () => controller.abort();
  }, [pageUrl, listRetry, token]);

  useEffect(() => {
    if (!sessionUrl || !token || session.current !== token) return;
    const controller = new AbortController();
    const { signal } = controller;
    void captureImportJson<CaptureSessionPage>(sessionUrl, token, { signal })
      .then(data => { if (!signal.aborted) setSessionList({ url: sessionUrl, data }); })
      .catch(cause => { if (!signal.aborted) setSessionList({ url: sessionUrl, error: cause.message }); });
    return () => controller.abort();
  }, [sessionUrl, listRetry, token]);

  useLayoutEffect(() => {
    if (review) {
      backToMessages.current?.focus();
    } else if (previewTrigger.current) {
      previewTrigger.current.focus();
      previewTrigger.current = null;
    }
  }, [review]);

  const start = () => {
    if (!token || !capabilities?.available || busy) return;
    if (retryDecode && job) {
      void runTask(async signal => {
        const next = await captureImportJson<CaptureImportJob>(`/api/capture-imports/${job.id}/retry`, token, {
          method: 'POST', signal,
        });
        await followTask(next, signal);
      });
      return;
    }
    if (!file) return;
    const size = files.reduce((total, item) => total + item.size, 0);
    const isRotation = files.length > 1;
    if (size > capabilities.maxBytes) { setError('The capture exceeds the server upload limit.'); return; }
    if (files.length > (capabilities.maxParts ?? 1)) { setError('Too many capture parts selected.'); return; }
    if (mappingFile && mappingFile.size > 64 * 1024) { setError('Node mapping exceeds 64 KiB.'); return; }
    if (fxtFile && fxtFile.size > 256 * 1024) { setError('FXT template exceeds 256 KiB.'); return; }
    const ftpPort = !job && analysisProfile === 'ftp-control' && ftpControlPort.trim() ? Number(ftpControlPort) : undefined;
    if (ftpPort !== undefined && (!/^\d+$/.test(ftpControlPort.trim()) || ftpPort < 1 || ftpPort > 65535)) {
      setError('Enter an FTP control port from 1 to 65535.');
      return;
    }
    const id = taskId || newCaptureImportId();
    if (!taskId) rememberPendingCapture(owner, { id, selected: [] });
    setTaskId(id);
    void runTask(async signal => {
      const nodeConfig = mappingFile && !job?.nodeConfig ? await readCaptureConfig(mappingFile, 'Node mapping') : undefined;
      const fxt = fxtFile && !job?.fxt ? await readCaptureConfig(fxtFile, 'FXT template') : undefined;
      const reserved = await captureImportJson<CaptureImportJob>('/api/capture-imports/intent', token, {
        method: 'POST', signal, headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id, filename: isRotation ? 'Capture rotation.pcapng' : file.name, size, nodeConfig, fxt,
          parts: isRotation ? files.map(item => ({ filename: item.name, size: item.size })) : undefined,
          analysisProfile: !job && analysisProfile ? analysisProfile : undefined, ftpControlPort: ftpPort }),
      });
      if (signal.aborted) return;
      if (reserved.state !== 'awaiting_upload') {
        await followTask(reserved, signal);
        return;
      }
      setJob(reserved);
      const body = new FormData();
      for (const item of files) body.append('file', item);
      body.append('importId', id);
      // The server may have retained the capture before the reply was lost.
      const next = await captureImportJson<CaptureImportJob>('/api/capture-imports', token, { method: 'POST', body, signal })
        .catch(cause => {
          if (!(cause instanceof CaptureImportConnectionError) || signal.aborted) throw cause;
          return readCaptureTask(id, token, signal);
        });
      await followTask(next, signal);
    });
  };

  const cancelTask = () => {
    if (!taskId || !token) return;
    void runTask(async signal => {
      try {
        await captureImportJson(`/api/capture-imports/${taskId}`, token, { method: 'DELETE', signal });
      } catch (cause) {
        if (!(cause instanceof CaptureImportRequestError && cause.status === 404)) throw cause;
      }
      if (!signal.aborted) {
        completeTask(taskId);
        onClose();
      }
    });
  };

  const copyMcpAccess = async () => {
    const signal = abort.current?.signal;
    if (!job || !signal || !token || mcpAccess === 'working') return;
    setMcpAccess('working');
    setError('');
    try {
      const { credential } = await captureImportJson<{ credential: string }>(
        `/api/capture-imports/${job.id}/read-access`, token, {
          method: 'POST', signal, headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(source && savedCaseId ? { caseId: savedCaseId } : {}),
        });
      if (signal.aborted || session.current !== token) return;
      await navigator.clipboard.writeText(credential);
      if (!signal.aborted) setMcpAccess('copied');
    } catch (cause) {
      if (!signal.aborted) {
        setMcpAccess('idle');
        setError(cause instanceof Error ? cause.message : 'MCP read access is unavailable.');
      }
    }
  };

  const exportAnalysis = () => {
    if (!job || !token) return;
    if (source) {
      if (!savedCaseId || !source.caseRevision || !source.decodeRevision) return;
      const { caseRevision, decodeRevision, pcapSha256 } = source;
      void runTask(signal => downloadCaptureAnalysis(job.id, '', {
        caseId: savedCaseId, caseRevision, decodeRevision, pcapSha256,
      }, token, signal));
    } else if (selected.size) {
      void runTask(signal => downloadCaptureAnalysis(job.id, '', { messageIds: [...selected] }, token, signal));
    } else {
      void runTask(signal => downloadCaptureAnalysis(job.id, filters, {}, token, signal));
    }
  };

  const inspect = async (message: CaptureImportMessage) => {
    const signal = abort.current?.signal;
    if (!token || !job || !signal || busy) return;
    const current = ++detailGeneration.current;
    const isCurrent = () => !signal.aborted && current === detailGeneration.current;
    setDetail(null);
    setDetailBusy(true);
    setError('');
    try {
      const data = await captureImportJson<{ fields: IENode[] }>(
        `/api/capture-imports/${job.id}/messages/${message.id}`, token, { signal });
      if (isCurrent()) setDetail({ message, fields: data.fields });
    } catch (cause) {
      if (isCurrent()) setError(cause instanceof Error ? cause.message : 'Fields unavailable.');
    } finally {
      if (isCurrent()) setDetailBusy(false);
    }
  };

  const openPreview = async (message: Pick<CaptureImportMessage, 'id' | 'sip'>, trigger: HTMLButtonElement, fieldId?: string) => {
    const signal = abort.current?.signal;
    if (!token || !job || !signal || busy) return;
    previewTrigger.current = trigger;
    detailGeneration.current += 1;
    setDetailBusy(false);
    setBusy(true);
    setError('');
    try {
      const data = await captureImportJson<CaptureImportDraft & { exchangeIds: string[] }>(`/api/capture-imports/${job.id}/preview`, token, {
        method: 'POST', signal, headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ focusMessageId: message.id }),
      });
      if (signal.aborted) return;
      const focus = data.steps.find(step => step.capture?.messageIds.includes(message.id));
      if (!focus) throw new Error('This message is unavailable in Preview.');
      setNearby(false);
      setReview({ steps: data.steps, focusId: focus.id, exchangeIds: data.exchangeIds, transactionSize: message.sip?.transactionSize, fieldId });
    } catch (cause) {
      if (!signal.aborted) setError(cause instanceof Error ? cause.message : 'Preview unavailable.');
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  };

  const addToSelection = (ids: Iterable<string>) => {
    setSelected(previous => {
      const next = new Set(previous);
      for (const id of ids) if (!included.has(id)) next.add(id);
      return next;
    });
  };

  const selectResults = async () => {
    const signal = abort.current?.signal;
    if (!token || !job || !signal || busy || !total) return;
    setBusy(true);
    setError('');
    try {
      const suffix = filters ? '?' + filters : '';
      const { messageIds } = await captureImportJson<{ messageIds: string[] }>(
        `/api/capture-imports/${job.id}/message-ids${suffix}`, token, { signal });
      if (!signal.aborted) addToSelection(messageIds);
    } catch (cause) {
      if (!signal.aborted) setError(cause instanceof Error ? cause.message : 'Could not select messages.');
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  };

  const descriptionLimit = capabilities?.descriptionScopeLimit;
  const descriptionFilters = !selected.size && view === 'messages' ? filters : '';
  const descriptionCount = selected.size || (descriptionFilters ? total : job?.summary?.messageCount ?? 0);
  const confirmImport = async (describe = false, detectedSession?: CaptureSession) => {
    const signal = abort.current?.signal;
    if (!token || !job || !signal || busy || (!selected.size && !describe)) return;
    const scopeCount = detectedSession?.messageCount ?? descriptionCount;
    if (describe && (source || !descriptionLimit || scopeCount > descriptionLimit || !scopeCount)) return;
    setBusy(true);
    setError('');
    try {
      let ids = detectedSession ? [] : [...selected];
      if (describe && !ids.length) {
        const scope = detectedSession ? new URLSearchParams({ sessionId: detectedSession.id }).toString() : descriptionFilters;
        const suffix = scope ? '?' + scope : '';
        const results = await captureImportJson<{ messageIds: string[] }>(
          `/api/capture-imports/${job.id}/message-ids${suffix}`, token, { signal });
        if (detectedSession && results.messageIds.length !== detectedSession.messageCount) {
          throw new Error('The session no longer matches the detected messages. Reopen the session before generating descriptions.');
        }
        if (!descriptionLimit || !results.messageIds.length || results.messageIds.length > descriptionLimit) {
          throw new Error('Select a smaller set of observations to generate descriptions.');
        }
        ids = results.messageIds;
      }
      const draft = await captureImportJson<CaptureImportDraft>(`/api/capture-imports/${job.id}/draft`, token, {
        method: 'POST', signal, headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ messageIds: ids }),
      });
      if (signal.aborted) return;
      if (!(await (describe ? onImport(draft, true) : onImport(draft)))) {
        throw new Error(source ? 'The Case or insertion point changed. Reopen the capture from Build.'
          : 'Your current draft could not be preserved or changed during import. Keep it open and try again.');
      }
      if (!source) completeTask(job.id);
      if (!signal.aborted) onClose();
    } catch (cause) {
      if (!signal.aborted) setError(cause instanceof Error ? cause.message : 'Could not add the selected messages.');
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  };

  const reviewSteps = useMemo(() => review && (nearby ? review.steps : review.steps.filter(step =>
    step.capture?.messageIds.some(id => review.exchangeIds.includes(id)))), [review, nearby]);
  const reviewEntry = useMemo(() => review?.fieldId
    ? { stepId: review.focusId, fieldId: review.fieldId, revision: 1, inspect: true } : undefined, [review]);
  const selectableReview = review?.exchangeIds.filter(id => !included.has(id) && !selected.has(id)) ?? [];
  const resultButton = (result: CaptureSessionResult, label: string) => <button type="button" className={MESSAGE_LINK}
    disabled={busy} onClick={event => void openPreview({ id: result.messageId }, event.currentTarget, result.fieldId)}
    title={`${result.sender} → ${result.recipient}`}>
    {label} · {result.status} · frame {result.frame}
  </button>;
  if (!token || session.current !== token) return null;

  return <WorkspaceDialog open={open} onExited={onExited} labelledBy="capture-import-title" onEscape={handleEscape}
    overlayClassName="z-[90]" className={`flex flex-col overflow-hidden ${review ? 'h-[92dvh] max-w-[86rem]' : 'max-w-4xl'}${windowsStudio ? ' studio-capture-window' : ''}`}>
      <div className="studio-capture-heading flex shrink-0 items-center justify-between border-b border-gray-200 px-4 py-3">
        <h2 id="capture-import-title" className="text-sm font-semibold text-gray-900">{source ? 'Add from capture' : 'Import PCAP'}</h2>
        <button type="button" aria-label="Close capture import" title="Close" disabled={busy && ready} onClick={requestClose}
          className="rounded p-1 text-gray-500 hover:bg-gray-100 disabled:opacity-50 focus-visible:ring-2 focus-visible:ring-blue-500"><X size={18} /></button>
      </div>
      <div hidden={Boolean(review)} className="min-h-0 space-y-3 overflow-y-auto p-4 text-xs text-gray-600">
        {!ready && !source && <>
          {needsFile && <div className={windowsStudio ? 'studio-capture-drop' : 'block font-medium text-gray-700'}
            data-dragging={windowsStudio && draggingCapture || undefined}
            onDragOver={windowsStudio ? event => {
              if (!event.dataTransfer.types.includes('Files')) return;
              event.preventDefault();
              event.dataTransfer.dropEffect = busy ? 'none' : 'copy';
              if (!busy) setDraggingCapture(true);
            } : undefined}
            onDragLeave={windowsStudio ? event => {
              if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
              setDraggingCapture(false);
            } : undefined}
            onDrop={windowsStudio ? event => {
              event.preventDefault();
              setDraggingCapture(false);
              if (busy) return;
              const dropped = Array.from(event.dataTransfer.files);
              if (!dropped.length) return;
              if (dropped.length > (capabilities?.maxParts ?? 1)) {
                setError('Too many capture parts selected.');
                return;
              }
              if (dropped.some(item => !/\.pcap(?:ng)?$/i.test(item.name))) {
                setError('Choose a PCAP or PCAPNG file.');
                return;
              }
              setFiles(dropped);
              setError('');
            } : undefined}>
            {windowsStudio ? <>
              <span className="studio-capture-file-title">{file ? file.name : 'Drop a capture here'}</span>
              <span className="studio-capture-file-hint">PCAP or PCAPNG</span>
              <GlassButton data-theme="light" icon={<Upload size={16} aria-hidden="true" />}
                disabled={busy} onClick={() => captureInput.current?.click()}>
                {file ? 'Choose another file' : 'Browse files'}
              </GlassButton>
            </> : <label htmlFor="capture-import-file">Capture file</label>}
            <input ref={captureInput} id="capture-import-file" type="file" accept=".pcap,.pcapng"
              multiple={(capabilities?.maxParts ?? 1) > 1} disabled={busy} onChange={event => {
              setFiles(Array.from(event.target.files ?? []));
              setError('');
            }} aria-label={windowsStudio ? 'Capture file' : undefined}
              hidden={windowsStudio}
              className={windowsStudio ? undefined : 'mt-2 block w-full rounded-md border border-gray-300 p-2 text-xs file:mr-3 file:rounded file:border-0 file:bg-gray-100 file:px-3 file:py-1.5 file:text-gray-700'} />
          </div>}
          {needsFile && files.length > 1 && <ol className="max-h-36 divide-y divide-gray-200 overflow-y-auto rounded-md border border-gray-200 text-gray-700"
            aria-label="Capture part order">
            {files.map((item, index) => <li key={index} className="flex min-w-0 items-center gap-2 px-2 py-1">
              <span className="text-gray-500">{index + 1}</span>
              <span className="min-w-0 flex-1 break-all">{item.name}</span>
              {[-1, 1].map(offset => <button key={offset} type="button"
                title={offset < 0 ? 'Move earlier' : 'Move later'}
                aria-label={`Move ${item.name} ${offset < 0 ? 'earlier' : 'later'}`}
                className="rounded p-1 text-slate-600 hover:bg-slate-100 disabled:opacity-30 focus-visible:ring-2 focus-visible:ring-blue-500"
                disabled={busy || index + offset < 0 || index + offset >= files.length} onClick={() => {
                  setFiles(previous => {
                    const next = [...previous];
                    [next[index], next[index + offset]] = [next[index + offset], next[index]];
                    return next;
                  });
                  setError('');
                }}>{offset < 0 ? <ArrowUp size={15} /> : <ArrowDown size={15} />}</button>)}
            </li>)}
          </ol>}
          {job?.analysisProfile && <p>Analysis profile · {job.analysisProfile.label}</p>}
          {job?.nodeConfig && <p className="break-words">Node mapping · {job.nodeConfig.filename}</p>}
          {job?.fxt && <p className="break-words">FXT fields · {job.fxt.filename}</p>}
          {needsFile && file && !job && <details className="space-y-2 text-gray-700">
            <summary className="cursor-pointer">Optional analysis settings</summary>
            {!!capabilities?.analysisProfiles?.length &&
              <label className="flex w-fit max-w-full flex-wrap items-center gap-2 text-gray-700">
                <span className="font-medium">Analysis profile</span>
                <select value={analysisProfile} disabled={busy} onChange={event => setAnalysisProfile(event.target.value)}
                  className="max-w-full rounded-md border border-gray-300 bg-white px-2 py-1.5 focus-visible:ring-2 focus-visible:ring-blue-500">
                  <option value="">None</option>
                  {capabilities.analysisProfiles.map(profile => <option key={profile.id} value={profile.id}>{profile.label}</option>)}
                </select>
              </label>}
            {analysisProfile === 'ftp-control' && <label className="flex w-fit flex-wrap items-center gap-2 text-gray-700">
              <span className="font-medium">FTP control port</span>
              <input type="text" inputMode="numeric" value={ftpControlPort} placeholder="21" disabled={busy}
                onChange={event => { setFtpControlPort(event.target.value); setError(''); }}
                className="w-20 rounded-md border border-gray-300 bg-white px-2 py-1.5 focus-visible:ring-2 focus-visible:ring-blue-500" />
            </label>}
            <div className="flex items-end gap-2">
                <label className="block min-w-0 flex-1 font-medium text-gray-700">
                  Node mapping (optional)
                  <input type="file" ref={mappingInput} disabled={busy}
                    onChange={event => { setMappingFile(event.target.files?.[0] || null); setError(''); }}
                    className="mt-2 block w-full rounded-md border border-gray-300 p-2 text-xs file:mr-3 file:rounded file:border-0 file:bg-gray-100 file:px-3 file:py-1.5 file:text-gray-700" />
                </label>
                {mappingFile && <button type="button" className={BUTTON} disabled={busy}
                  onClick={() => { setMappingFile(null); if (mappingInput.current) mappingInput.current.value = ''; }}>
                  Clear
                </button>}
            </div>
            <div className="flex items-end gap-2">
                <label className="block min-w-0 flex-1 font-medium text-gray-700">
                  FXT field selection (optional)
                  <input type="file" ref={fxtInput} disabled={busy} onChange={event => {
                    setFxtFile(event.target.files?.[0] || null); setError('');
                  }} className="mt-2 block w-full rounded-md border border-gray-300 p-2 text-xs file:mr-3 file:rounded file:border-0 file:bg-gray-100 file:px-3 file:py-1.5 file:text-gray-700" />
                </label>
                {fxtFile && <button type="button" className={BUTTON} disabled={busy} aria-label="Clear FXT selection"
                  onClick={() => { setFxtFile(null); if (fxtInput.current) fxtInput.current.value = ''; }}>Clear</button>}
            </div>
          </details>}
          {capabilities && <p>{capabilities.available ? `Upload limit: ${Math.floor(capabilities.maxBytes / 1024 / 1024)} MB.` : capabilities.reason}</p>}
          {job?.state === 'awaiting_upload' && !job.error && !busy && <p role="status">Upload incomplete: {job.filename}.</p>}
          {!capabilities && !error && <p role="status">Checking decoder availability…</p>}
        </>}
        {!ready && busy && <p role="status" className={`flex items-center gap-2${windowsStudio ? ' studio-capture-progress' : ''}`}>
          <Loader2 size={14} className="animate-spin motion-reduce:animate-none" />
          {source || job?.state === 'ready' ? 'Loading decoded messages…' : job?.state === 'queued' ? 'Waiting for decoder…'
            : job?.state === 'decoding' ? 'Decoding messages…' : 'Uploading capture…'}
        </p>}
        {ready && <div className={windowsStudio ? 'studio-capture-ready space-y-3' : 'contents'}>
          <div className="flex flex-wrap items-start justify-between gap-2">
            <p className="min-w-0 break-words font-medium text-gray-800">{job?.filename}</p>
            <div className="flex flex-wrap items-center gap-2">
              {view === 'messages' && (!source || !!(savedCaseId && source.caseRevision && source.decodeRevision)) &&
                <button type="button" className={`${BUTTON} inline-flex items-center gap-1.5`}
                  disabled={busy || (!source && !selected.size && (loadingList || !total))}
                  onClick={exportAnalysis}>
                  <Download size={14} aria-hidden="true" />{source ? 'Export saved observations' : selected.size ? 'Export selected' : captureSession && !filter ? 'Export session' : filters ? 'Export filtered' : 'Export observations'}
                </button>}
              {mcpAccess === 'copied' && <span role="status">Copied. Expires in 1 hour.</span>}
              <button type="button" className={`${BUTTON} inline-flex items-center gap-1.5`}
                disabled={busy || mcpAccess === 'working'} onClick={() => void copyMcpAccess()}>
                <Copy size={14} aria-hidden="true" />Copy {source && savedCaseId ? 'Case' : 'capture'} MCP token
              </button>
            </div>
          </div>
          <p>{job.summary?.packetCount} packets · {job.summary?.messageCount} decoded messages{source && ` · ${included.size} in Case`}</p>
          {job.fxt && <p className="break-words">FXT fields · {job.fxt.filename}</p>}
          {job.analysisProfile && <p className="break-words">{job.analysisProfile.label} · {job.summary?.templateMatchCount ?? 0} rule matches</p>}
          {job.analysisProfile?.ftpControlPort !== undefined && <p>FTP control port · {job.analysisProfile.ftpControlPort}</p>}
          {!!job.rotationParts?.length && <p>{job.rotationParts.length} original capture parts</p>}
          {!!job.summary?.undecodedDlt152Packets && <p>{job.summary.undecodedDlt152Packets} undecoded DLT 152 packets.</p>}
          {!!job.summary?.undecodedDlt149Packets && <p>{job.summary.undecodedDlt149Packets} undecoded DLT 149 packets.</p>}
          {!!job?.summary?.unrepresentedPacketCount && <p>{job.summary.unrepresentedPacketCount} packets outside the decoded messages remain in the original capture.</p>}
          {(job.summary?.protocols?.includes('SIP') || !!job.summary?.templateSessionTypes) && <div role="group" aria-label="Capture view" className="flex flex-wrap gap-1">
            <button type="button" aria-pressed={view === 'messages' && !captureSession} disabled={busy}
              className={`${BUTTON} ${view === 'messages' && !captureSession ? 'border-blue-500 bg-blue-50' : ''}`}
              onClick={() => { setCaptureSession(null); setView('messages'); }}>Messages</button>
            {job.summary?.protocols?.includes('SIP') && <button type="button" aria-pressed={sessionKind === 'sip' && (view === 'sessions' || !!captureSession)} disabled={busy}
              className={`${BUTTON} ${sessionKind === 'sip' && (view === 'sessions' || captureSession) ? 'border-blue-500 bg-blue-50' : ''}`}
              onClick={() => { if (sessionKind !== 'sip') { setSessionOutcome(''); setSessionPage(0); } setSessionKind('sip'); setView('sessions'); }}>Sessions</button>}
            {!!job.summary?.templateSessionTypes && <button type="button" aria-pressed={sessionKind === 'fxt' && (view === 'sessions' || !!captureSession)} disabled={busy}
              className={`${BUTTON} ${sessionKind === 'fxt' && (view === 'sessions' || captureSession) ? 'border-blue-500 bg-blue-50' : ''}`}
              onClick={() => { if (sessionKind !== 'fxt') { setSessionOutcome(''); setSessionPage(0); } setSessionKind('fxt'); setView('sessions'); }}>{job.analysisProfile ? 'Analysis sessions' : 'FXT sessions'}</button>}
          </div>}
          {view === 'sessions' && <>
            <div className="flex flex-wrap items-center gap-2">
              <input type="search" aria-label="Find sessions" placeholder={sessionKind === 'fxt' ? 'Find type, key, party or UTC time' : 'Find party, UTC time or SIP status'} value={sessionQuery}
                maxLength={512} disabled={busy} onChange={event => { setSessionQuery(event.target.value); setSessionPage(0); }}
                className="min-w-44 flex-1 rounded-md border border-gray-300 px-2 py-1.5" />
              <select aria-label="Session outcome" value={sessionOutcome} disabled={busy}
                onChange={event => { setSessionOutcome(event.target.value); setSessionPage(0); }}
                className="rounded-md border border-gray-300 bg-white px-2 py-1.5 focus-visible:ring-2 focus-visible:ring-blue-500">
                <option value="">All outcomes</option>
                {Object.entries(sessionKind === 'fxt' ? FXT_OUTCOMES : IMS_OUTCOMES).map(([key, value]) => <option key={key} value={key}>{value}</option>)}
              </select>
              {sessionKind === 'fxt' && !job.analysisProfile && <label className="flex items-center gap-1">
                <input type="checkbox" checked={templateOutcomeFilter} disabled={busy}
                  onChange={event => { setTemplateOutcomeFilter(event.target.checked); setSessionPage(0); }} />
                Apply template outcome filter
              </label>}
            </div>
            <div aria-busy={!sessionResult} className="max-h-[44vh] overflow-auto rounded-md border border-gray-200">
              {sessionResult?.data?.sessions.map(item => <div key={item.id} role="group" aria-label={`${item.caller} to ${item.callee}`} className="space-y-1 border-b border-gray-200 p-2 last:border-b-0">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <span className="min-w-0 break-all font-medium text-gray-800">{item.name && `${item.name} · `}{item.caller} → {item.callee}</span>
                  <div className="flex flex-wrap items-center gap-2">
                    <button type="button" className={BUTTON} disabled={busy} onClick={() => {
                      setCaptureSession(item); setScopedQuery(''); setScopedPage(0); setView('messages');
                    }}>Open {item.messageCount} messages</button>
                    {!source && !!descriptionLimit && item.messageCount > 0 && item.messageCount <= descriptionLimit &&
                      <button type="button" className={BUTTON} disabled={busy}
                        aria-label={`Generate descriptions for ${item.messageCount} messages`}
                        onClick={() => void confirmImport(true, item)}>Generate descriptions</button>}
                  </div>
                </div>
                <p>{SESSION_OUTCOMES[item.outcome] || item.outcome}{item.reason && ` · ${item.reason}`} · frames {item.firstFrame}–{item.lastFrame}
                  {item.includesFocus && ' · Contains Case message'}</p>
                <p className="break-words tabular-nums">{captureTime(item.startTime)} → {captureTime(item.endTime)}</p>
                <div className="flex flex-wrap gap-x-4 gap-y-1">
                  {Object.entries(item.results).map(([outcome, result]) => <span key={outcome}>
                    {resultButton(result, SESSION_OUTCOMES[outcome as CaptureSessionOutcome])}
                    {' · '}{result.sender} → {result.recipient}
                    {result.errorOrigin && <span> · {result.errorOrigin.side === 'called' ? 'Called' : 'Calling'} side · {' '}
                      <button type="button" className={MESSAGE_LINK} disabled={busy}
                        onClick={event => void openPreview({ id: result.errorOrigin!.messageId }, event.currentTarget)}>
                        Origin {result.errorOrigin.sender}, frame {result.errorOrigin.frame}
                      </button>
                      {result.errorOrigin.basis === 'same-run-evidence' && ' · Attached evidence'}
                    </span>}
                  </span>)}
                  {item.branches.filter(branch => !Object.values(item.results).some(result => result.messageId === branch.messageId))
                    .map(branch => <span key={branch.messageId}>{resultButton(branch,
                      branch.outcome ? SESSION_OUTCOMES[branch.outcome] : item.kind === 'fxt' ? 'Observed evidence' : 'Observed INVITE response')}</span>)}
                </div>
              </div>)}
              {!sessionResult && <p role="status" className="p-3">Loading sessions…</p>}
              {sessionResult?.data && !sessionResult.data.sessions.length && <p className="p-3">No matching sessions.</p>}
              {sessionResult?.error && <div className="flex items-center gap-2 p-2">
                <span role="alert">{sessionResult.error}</span>
                <button type="button" className={BUTTON} onClick={() => { setSessionList(null); setListRetry(value => value + 1); }}>Retry list</button>
              </div>}
            </div>
            {sessionResult?.data && (sessionPage > 0 || sessionResult.data.matchedCount > sessionResult.data.pageSize) &&
              <div className="flex items-center justify-end gap-2">
                <button type="button" className={BUTTON} disabled={busy || !sessionPage} onClick={() => setSessionPage(value => value - 1)}>Previous</button>
                <span>{sessionPage + 1} / {Math.ceil(sessionResult.data.matchedCount / sessionResult.data.pageSize)}</span>
                <button type="button" className={BUTTON} disabled={busy || (sessionPage + 1) * sessionResult.data.pageSize >= sessionResult.data.matchedCount}
                  onClick={() => setSessionPage(value => value + 1)}>Next</button>
              </div>}
          </>}
          {view === 'messages' && <>
          {captureSession && <p className="break-all font-medium text-gray-800">
            {captureSession.caller} → {captureSession.callee} · {SESSION_OUTCOMES[captureSession.outcome]}
          </p>}
          <div className="flex flex-wrap items-center gap-2">
            <input type="search" aria-label="Filter decoded messages" placeholder="Find message, address or frame" value={captureSession ? scopedQuery : query}
              maxLength={512} disabled={busy} onChange={event => {
                (captureSession ? setScopedQuery : setQuery)(event.target.value); setMessagePage(0);
              }}
              className="min-w-44 flex-1 rounded-md border border-gray-300 px-2 py-1.5" />
            {!captureSession && !!job.summary?.protocols?.length && <select aria-label="Protocol" value={protocol} disabled={busy}
              onChange={event => { setProtocol(event.target.value); setFtpStream(''); setPage(0); }}
              className="rounded-md border border-gray-300 bg-white px-2 py-1.5 focus-visible:ring-2 focus-visible:ring-blue-500">
              <option value="">All protocols</option>
              {job.summary.protocols.map(item => <option key={item}>{item}</option>)}
            </select>}
            {!captureSession && protocol === 'FTP' && ftpStream && <button type="button" className={BUTTON}
              onClick={() => { setFtpStream(''); setPage(0); }} aria-label="Clear FTP connection filter">
              <span>TCP stream {ftpStream}</span> <X size={12} className="inline" />
            </button>}
            {!captureSession && job.summary?.templateMatchCount !== undefined && <select aria-label="Analysis matches" value={templateFilter} disabled={busy}
              onChange={event => { setTemplateFilter(event.target.value); setPage(0); }}
              className="rounded-md border border-gray-300 bg-white px-2 py-1.5 focus-visible:ring-2 focus-visible:ring-blue-500">
              <option value="">All observations</option>
              <option value="visible">Analysis matches</option>
              <option value="bookmarks">Bookmarked matches</option>
              <option value="all">Matches including hidden rules</option>
            </select>}
            {!filters && job.analysisProfile && !!job.summary?.templateMatchCount && <button type="button" className={BUTTON}
              disabled={busy} onClick={() => { setTemplateFilter('visible'); setPage(0); }}>Show analysis matches</button>}
            {filters && <button type="button" className={BUTTON} disabled={busy}
              onClick={clearMessageFilters}>Show all messages</button>}
            <button type="button" className={BUTTON} disabled={busy || !total}
              onClick={() => void selectResults()}>{filters ? 'Select results' : 'Select all'}</button>
            <button type="button" className={BUTTON} disabled={busy || !selected.size} onClick={() => setSelected(new Set())}>Clear selection</button>
          </div>
          {ngapFiltered && <div className="flex flex-wrap items-end gap-2">
            <label className="flex min-w-0 flex-1 flex-col gap-1">
              RAN UE NGAP ID
              <input inputMode="numeric" maxLength={20} disabled={busy} value={ranUeId}
                onChange={event => { setRanUeId(event.target.value); setPage(0); }}
                className="w-full rounded-md border border-gray-300 px-2 py-1.5 focus-visible:ring-2 focus-visible:ring-blue-500" />
            </label>
            <label className="flex min-w-0 flex-1 flex-col gap-1">
              AMF UE NGAP ID
              <input inputMode="numeric" maxLength={20} disabled={busy} value={amfUeId}
                onChange={event => { setAmfUeId(event.target.value); setPage(0); }}
                className="w-full rounded-md border border-gray-300 px-2 py-1.5 focus-visible:ring-2 focus-visible:ring-blue-500" />
            </label>
            {association && <button type="button" disabled={busy} className={`${BUTTON} inline-flex items-center gap-1`}
              aria-label={`Clear ${associationLabel(association)} filter`}
              onClick={() => { setAssociation(null); setPage(0); }}>
              {associationLabel(association)} <X size={12} aria-hidden="true" />
            </button>}
          </div>}
          {radioFiltered && <div className="flex flex-wrap items-end gap-2">
            <label className="flex min-w-24 flex-1 flex-col gap-1">Radio UE ID
              <input inputMode="numeric" maxLength={5} disabled={busy} value={radioUeId}
                onChange={event => { setRadioUeId(event.target.value.trim()); setPage(0); }} className={BUTTON} />
            </label>
            <label className="flex flex-col gap-1">Radio direction
              <select value={radioDirection} disabled={busy} onChange={event => { setRadioDirection(event.target.value); setPage(0); }} className={BUTTON}>
                <option value="">All directions</option><option value="uplink">Uplink</option>
                <option value="downlink">Downlink</option><option value="unknown">Unknown</option>
              </select>
            </label>
            <label className="flex flex-col gap-1">Bearer type
              <select value={radioBearerType} disabled={busy} onChange={event => { setRadioBearerType(event.target.value); setPage(0); }} className={BUTTON}>
                <option value="">All bearers</option><option>SRB</option><option>DRB</option>
              </select>
            </label>
            <label className="flex min-w-24 flex-1 flex-col gap-1">Bearer ID
              <input inputMode="numeric" maxLength={5} disabled={busy} value={radioBearerId}
                onChange={event => { setRadioBearerId(event.target.value.trim()); setPage(0); }} className={BUTTON} />
            </label>
            {radioScope && <button type="button" className={BUTTON} disabled={busy}
              onClick={() => { setRadioScope(''); setPage(0); }}>Clear radio context</button>}
          </div>}
          <div ref={listScroll} aria-busy={loadingList} className="max-h-[44vh] overflow-auto rounded-md border border-gray-200">
            <table className="w-full text-left text-xs">
              <thead className="sticky top-0 bg-gray-50 text-gray-700"><tr>
                <th scope="col" className="p-2">Use</th><th scope="col" className="p-2">Frame</th>
                <th scope="col" className="p-2">Message</th><th scope="col" className="hidden p-2 sm:table-cell">Peers</th>
              </tr></thead>
              <tbody>{visible.map(message => {
                const counterpart = message.counterpart;
                const observedAssociation = message.ngap?.association;
                const frames = frameLabel(message);
                const alreadyIncluded = included.has(message.id);
                return <tr key={message.id} className={`border-t border-gray-100 align-top ${selected.has(message.id) ? 'bg-blue-50/50' : ''}`}>
                  <td className="p-2">
                    <input type="checkbox" aria-label={`Include ${message.messageName}, frame ${frames}`}
                      checked={alreadyIncluded || selected.has(message.id)} disabled={busy || alreadyIncluded}
                      onChange={event => {
                        const checked = event.target.checked;
                        setSelected(previous => {
                          const next = new Set(previous);
                          if (checked) next.add(message.id);
                          else next.delete(message.id);
                          return next;
                        });
                      }} />
                    {alreadyIncluded && <span className="mt-1 block whitespace-nowrap text-gray-500">In Case</span>}
                  </td>
                  <td className="w-14 break-words p-2 tabular-nums sm:w-24">{frames}</td>
                  <td className="min-w-0 p-2">
                    <button type="button" className={`${MESSAGE_LINK} break-all`} disabled={busy}
                      onClick={() => void inspect(message)}>{message.protocol} · {templateFilter && message.templateMatch ? message.templateMatch.title : message.messageName}</button>
                    <button type="button" disabled={busy} aria-label={`Preview ${message.messageName}, frame ${frames}`}
                      title={counterpart || (message.sip?.transactionSize ?? 0) > 1 ? 'Preview exchange' : 'Preview message'}
                      className="ml-1 inline-flex rounded p-1 align-middle text-gray-600 hover:bg-gray-100 focus-visible:ring-2 focus-visible:ring-blue-500"
                      onClick={event => void openPreview(message, event.currentTarget)}><ArrowRightLeft size={14} /></button>
                    {counterpart && <p className="mt-0.5 text-gray-600">
                      {counterpart.http?.kind === 'response' ? `Response ${counterpart.http.status ?? ''}` : 'Request'} · frame {frameLabel(counterpart)}
                    </p>}
                    {message.sip && <p className="mt-0.5 text-gray-600">
                      {message.sip.method} · CSeq {message.sip.cseq}
                      {!!message.sip.finalStatuses?.length && ` · Final response ${message.sip.finalStatuses.join(', ')}`}
                      {message.sip.retransmissionOf && ' · Retransmission'}
                    </p>}
                    {message.ftpStream && !ftpStream && <button type="button" disabled={busy}
                      className={`${MESSAGE_LINK} block`} onClick={() => {
                        setProtocol('FTP'); setFtpStream(message.ftpStream ?? ''); setQuery(''); setPage(0);
                      }}>Show FTP connection</button>}
                    {message.pfcp && <p className="mt-0.5 break-words text-gray-600">
                      Sequence {message.pfcp.sequence}
                      {message.pfcp.seid && ` · SEID ${message.pfcp.seid}`}
                      {message.pfcp.cause && ` · Cause ${message.pfcp.cause}`}
                    </p>}
                    {message.radioBearer && <p className="mt-0.5 break-words text-gray-600">
                      {radioBearerLabel(message.radioBearer)}
                      {message.radioBearer.scope && <button type="button" className={`${MESSAGE_LINK} ml-2`} disabled={busy}
                        onClick={() => { setProtocol(message.protocol); setRadioScope(message.radioBearer?.scope ?? ''); setPage(0); }}>
                        Same radio context
                      </button>}
                    </p>}
                    {message.ngap && <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-gray-600">
                      {message.ngap.ranUeId !== undefined && <span>RAN UE NGAP ID {message.ngap.ranUeId}</span>}
                      {message.ngap.amfUeId !== undefined && <span>AMF UE NGAP ID {message.ngap.amfUeId}</span>}
                      {observedAssociation ? <button type="button" disabled={busy} className={MESSAGE_LINK}
                        title="Filter by this SCTP association" onClick={() => {
                          setAssociation(observedAssociation);
                          setProtocol(message.protocol);
                          setPage(0);
                        }}>{associationLabel(observedAssociation)}</button> : <span>SCTP association unknown</span>}
                    </div>}
                    {message.warnings.map(warning => <p key={warning} className="mt-1 text-amber-800">{warning}</p>)}
                    <p className="mt-0.5 break-all text-gray-600 sm:hidden">{message.src}:{message.src_port} → {message.dst}:{message.dst_port}</p>
                  </td>
                  <td className="hidden w-56 break-all p-2 sm:table-cell">{message.src}:{message.src_port} → {message.dst}:{message.dst_port}</td>
                </tr>;
              })}</tbody>
            </table>
            {loadingList && <p className="p-3" role="status">Loading messages…</p>}
            {listResult?.page && !visible.length && <p className="p-3">No matching messages.</p>}
          </div>
          {listResult?.error && <div className="flex items-center gap-2">
            <span role="alert">{listResult.error}</span>
            <button type="button" className={BUTTON} onClick={() => { setListed(null); setListRetry(value => value + 1); }}>Retry list</button>
          </div>}
          {(pageCount > 1 || messagePage > 0) && <div className="flex items-center justify-end gap-2">
            <button type="button" className={BUTTON} disabled={busy || loadingList || !messagePage} onClick={() => setMessagePage(value => value - 1)}>Previous</button>
            <span>{messagePage + 1}{pageCount > 0 && ` / ${pageCount}`}</span>
            <button type="button" className={BUTTON} disabled={busy || loadingList || messagePage + 1 >= pageCount}
              onClick={() => setMessagePage(value => value + 1)}>Next</button>
          </div>}
          {busy && !review && <p role="status">Working with selected messages…</p>}
          {detailBusy && <p role="status">Loading captured fields…</p>}
          {detail && <div className="border-t border-gray-200 pt-3">
            <h3 className="mb-2 font-medium text-gray-800">{detail.message.messageName} · frame {frameLabel(detail.message)}</h3>
            <IERenderer data={detail.fields} readOnly detailView onDataChange={() => {}} />
          </div>}
          </>}
        </div>}
      </div>
      {review && reviewSteps && <>
        <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-gray-200 px-4 py-2 text-xs text-gray-600">
          <button ref={backToMessages} type="button" className={`${BUTTON} inline-flex items-center gap-1.5`} onClick={closePreview}>
            <ArrowLeft size={14} />{view === 'sessions' ? 'Back to sessions' : 'Back to messages'}
          </button>
          <span>{reviewSteps.length} of {job?.summary?.messageCount} decoded messages</span>
          {review.transactionSize && review.transactionSize > review.exchangeIds.length && <span role="status">
            {review.exchangeIds.length} of {review.transactionSize} SIP transaction observations
          </span>}
          {review.steps.length > review.exchangeIds.length && <label className="flex items-center gap-1.5">
            <input type="checkbox" checked={nearby} onChange={event => setNearby(event.target.checked)} />Show nearby messages
          </label>}
        </div>
        <div className="relative min-h-0 flex-1">
          <Suspense fallback={<p role="status" className="p-4 text-xs text-gray-600">Loading Preview…</p>}>
            <PreviewMode steps={reviewSteps} initialSelectedStepId={review.focusId} useInstanceLanes={false}
              readingEntry={reviewEntry}
              compactRecordedDetails allowDialogShortcuts />
          </Suspense>
        </div>
      </>}
      {error && <p role="alert" className="shrink-0 border-t border-red-100 bg-red-50 px-4 py-2 text-xs text-red-800">{error}</p>}
      <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-gray-200 px-4 py-3">
        {ready && <p aria-live="polite" className="mr-auto text-xs text-gray-600">
          {selected.size} selected{source && (source.insertAfter ? ` · After step ${source.insertAfter.stepNumber}` : ' · End of flow')}
          {!source && !review && descriptionFilters && !loadingList && ` · ${descriptionCount} filtered observations`}
          {!source && !review && descriptionLimit && descriptionCount > descriptionLimit && ` · Select or filter to at most ${descriptionLimit} observations to generate descriptions.`}
        </p>}
        {!review && <button type="button" className={BUTTON} disabled={busy && ready} onClick={requestClose}>Close</button>}
        {!review && !source && taskId && (job || !busy) &&
          <button type="button" className={BUTTON} disabled={busy && ready} onClick={cancelTask}>Cancel import</button>}
        {review && <button type="button" className={BUTTON} disabled={busy || !selectableReview.length}
          onClick={() => addToSelection(selectableReview)}>{review.exchangeIds.length > 1 ? 'Select exchange' : 'Select message'}</button>}
        {ready && !source && !review && !!descriptionLimit && (view === 'messages' || selected.size > 0) && <button type="button" className={BUTTON}
          title={selected.size ? 'Review descriptions for the selected observations in a new draft'
            : descriptionFilters ? 'Review descriptions for the filtered observations in a new draft'
            : 'Review descriptions for this capture in a new draft'}
          disabled={busy || !descriptionCount || descriptionCount > descriptionLimit} onClick={() => void confirmImport(true)}>{view === 'sessions' ? 'Generate for selection' : 'Generate descriptions'}</button>}
        {ready ? <button type="button" disabled={busy || !selected.size} onClick={() => void confirmImport()} className={PRIMARY}>
          {source ? (busy ? 'Adding…' : 'Add to Case') : (busy ? 'Creating draft…' : 'Create new draft')}
        </button> : source ? (error && <button type="button" className={BUTTON} onClick={() => setRetry(value => value + 1)}>Retry</button>)
          : isDecoding(job) || (taskId && (statusUnknown || (!job && !file))) ?
            <button type="button" disabled={busy} onClick={() => void checkTask(taskId)} className={PRIMARY}>Check import status</button>
          : <button type="button" disabled={(!file && !retryDecode) || !capabilities?.available || busy} onClick={start} className={PRIMARY}>
            <Upload size={14} />{retryDecode ? 'Retry decoding' : 'Decode capture'}
          </button>}
      </div>
    </WorkspaceDialog>;
}

import { useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { ArrowLeft, Braces, ChevronDown, Download, RefreshCw, FileText, MessageSquare } from 'lucide-react';
import type { IENode, MessageStep } from '../types/ie';
import { AuthContext } from '../contexts/authContextBase';
import { useCapturedDecode } from '../hooks/useCapturedDecode';
import { capturedAssetFetch, downloadPrivateCapture, isPrivateCaptureUrl, radioBearerLabel } from '../utils/captureImport';
import { capturedMessageFields } from '../utils/capturedMessageFields';
import IERenderer from './ie-renderer/IERenderer';
import type { FlowNote } from '../utils/flowContent';
import { descriptionFieldOptions, renderedDescriptionFieldPath, resolveDescriptionField } from '../utils/descriptionFields';
import { captureHighlights } from '../utils/captureHighlights';
import { httpMessageInfo } from '../utils/httpMessage';
import { isApplicationReceiptKind } from '../utils/aatTimelineIntegrity';
import { loadMessageDetail, loadMessageLibraryIndex } from '../utils/dataLoader';
import { findMessageLibraryCandidates, withoutUnpublishedDemoIdentity } from '../utils/messageLibraryReference';
import { resolveSpecReference } from '../utils/markdown';
import MessageDocumentation from './MessageDocumentation';
import {
  applyCapturedIeTruth,
  capturedDecoderSubtreeAlias,
  capturedIeTruthLabel,
  capturedIeTreeForTruth,
  capturedIeReadingTree,
  findEmbeddedNasMessageScopes,
  findMissingCapturedIeTruthNodes,
  mergeCapturedIeTruthAtPaths,
  mergeCapturedIeTreeWithTruth,
  type CapturedIeTruth,
} from '../utils/capturedIeTruth';
import { isCompletePreparedCapturedIeTruth } from '../utils/preparedCapturedIeTruth';
import './capture-parameters.css';

const ieTruthCacheKey = (referenceKey: string, nodeIds: string[]) => JSON.stringify([referenceKey, nodeIds]);

type IeTruthContext = {
  referenceKey: string;
  protocol: string;
  messageName: string;
  messageId?: string;
  source: string;
  target: string;
  primary_ref?: MessageStep['primary_ref'];
};

type IeTruthTarget = ReturnType<typeof findMissingCapturedIeTruthNodes>[number] & {
  truthContext: IeTruthContext;
};

const ieTruthRequest = (target: IeTruthTarget) => ({
  protocol: target.truthContext.protocol,
  message_name: target.truthContext.messageName,
  message_id: target.truthContext.messageId,
  source: target.truthContext.source,
  target: target.truthContext.target,
  primary_ref: target.truthContext.primary_ref,
  target_path: target.path.map(capturedIeTruthLabel),
  target_path_ids: target.nodeIds,
  captured_ie: capturedIeTreeForTruth(target.node),
});

type EmbeddedReferenceResult = {
  status: 'loading' | 'ready' | 'unmatched' | 'ambiguous' | 'error';
  reference: MessageStep | null;
};

export type CaptureParametersProps = {
  step: MessageStep;
  fullDecode?: boolean;
  onFullDecodeChange?: (value: boolean) => void;
  onOpenSpec?: (url: string) => void;
  continuityKey?: string;
  publicCaseId?: string;
  documentationCollapsed?: boolean;
  compactRecordedDetails?: boolean;
  fieldNotes?: FlowNote[];
  onOpenFieldNote?: (note: FlowNote, trigger: HTMLButtonElement) => void;
  revealField?: { path: string[] } | { fieldId: string };
};

export default function CaptureParameters(props: CaptureParametersProps) {
  const token = useContext(AuthContext)?.token ?? null;
  const decode = useCapturedDecode(props.step.capture, token);
  return <CaptureParametersView {...props} decode={decode} />;
}

// Captured values use the same field renderer as the original callflow payload.
export function CaptureParametersView({ step: inputStep, fullDecode, onFullDecodeChange, onOpenSpec, continuityKey, publicCaseId, documentationCollapsed = false, compactRecordedDetails = false, fieldNotes, onOpenFieldNote, revealField: externalReveal, decode }: CaptureParametersProps & {
  decode: ReturnType<typeof useCapturedDecode>;
}) {
  const token = useContext(AuthContext)?.token ?? null;
  // Ingestion is observation authoring, not a Truth-generation trigger. New
  // private assets may read only already prepared explanations, like releases.
  const preparedOnly = Boolean(publicCaseId || inputStep.capture?.assetId);
  const [downloadError, setDownloadError] = useState('');
  const [templateReveal, setTemplateReveal] = useState<{ key: string; fieldId: string }>();
  const revealKey = `${inputStep.id}:${inputStep.capture?.detailUrl ?? ''}`;
  const revealField = templateReveal?.key === revealKey ? templateReveal : externalReveal;
  const detailUrl = inputStep.capture?.detailUrl;
  const sharedPcapUrl = publicCaseId && inputStep.capture?.captureId
    && inputStep.capture.frames.length > 0
    && inputStep.capture.evidenceKind !== 'user_plane_pcap'
    && !isApplicationReceiptKind(inputStep.capture.evidenceKind)
    ? `/api/cases/${encodeURIComponent(publicCaseId)}/captures/${encodeURIComponent(inputStep.capture.captureId)}/source-pcap`
    : undefined;
  const versionedPcapUrl = sharedPcapUrl && inputStep.capture?.sourcePcapUrl?.startsWith(`${sharedPcapUrl}?revision=`)
    ? inputStep.capture.sourcePcapUrl : undefined;
  const storedSharedPcapUrl = inputStep.capture?.sourcePcapUrl?.match(/^\/api\/cases\/(?!vonr-two-ue-voice-call\/)[A-Za-z0-9_-]+\/captures\/[A-Za-z0-9_-]+\/source-pcap$/)?.[0];
  const selectedPcapUrl = publicCaseId === 'vonr-two-ue-voice-call' ? undefined : versionedPcapUrl ?? sharedPcapUrl ?? storedSharedPcapUrl;
  const selectedPcap = !!selectedPcapUrl
    && inputStep.capture?.sourcePcapScope !== 'original'
    && !['software-log', 'software-mac-trace', 'software-lte-mac-trace'].includes(inputStep.capture?.transport || '')
    && !inputStep.capture?.evidenceBasis?.startsWith('lte_mac_') && !inputStep.capture?.f1Evidence;
  const frameMapLink = selectedPcap && <a className="inline-flex items-center gap-1 text-xs text-blue-700 hover:underline"
    href={selectedPcapUrl + (versionedPcapUrl ? '&' : '?') + 'frame-map=1'}><Download className="h-3.5 w-3.5" />Frame map</a>;
  const { carrierUrls, detailUrls, hops, decoded, decodePending, decodeError, showLoading, retryDecode } = decode;
  const layers = inputStep.capture?.detailLayers;
  const step = useMemo(() => {
    if (!inputStep.capture || !detailUrl || !decoded[carrierUrls[0]]) return inputStep;
    const carrier = decoded[carrierUrls[0]];
    const fields: IENode[] = [...carrier, ...carrierUrls.slice(1).flatMap((url, index) => decoded[url] ? [{
      id: `scp-decoded-hop-${index}`, type: 'container' as const, isExpanded: false,
      label: `SCP relay raw decode · ${hops[index + 1].source} → ${hops[index + 1].target}`, children: decoded[url],
    }] : [])];
    // Lazy loading refreshes the outer observation, not the separately decoded
    // payloads retained by same-frame folding. Keep those evidence containers
    // even when this endpoint returns only its original physical carrier.
    const loadedIds = new Set<string>();
    const indexIds = (nodes: IENode[]) => nodes.forEach(node => {
      loadedIds.add(node.id);
      if (node.type === 'container') indexIds(node.children);
    });
    indexIds(fields);
    const loadedLayers = new Map(layers?.filter(layer => decoded[layer.url]).map(layer => [layer.id, layer]));
    fields.push(...inputStep.capture.fields.flatMap(node => {
      if (!node.id.startsWith('layer-') || loadedIds.has(node.id)) return [];
      const layer = loadedLayers.get(node.id);
      if (!layer) return [node];
      const children = decoded[layer.url];
      return [{ id: layer.id, label: layer.label, type: 'container' as const, children, isExpanded: true,
        readingAliasOf: layer.aliasesCarrier && children.length === 1 ? capturedDecoderSubtreeAlias(carrier, children[0]) : undefined }];
    }));
    return { ...inputStep, capture: { ...inputStep.capture, fields } };
  }, [inputStep, detailUrl, carrierUrls, layers, hops, decoded]);
  const [localDecoder, setLocalDecoder] = useState(false);
  const [templateOnly, setTemplateOnly] = useState(false);
  const [referenceForStep, setReferenceForStep] = useState<{ key: string; value: MessageStep | null } | null>(null);
  const [referenceStatus, setReferenceStatus] = useState<'idle' | 'loading' | 'ready' | 'unmatched' | 'ambiguous' | 'error'>('idle');
  const [referenceAttempt, setReferenceAttempt] = useState(0);
  const [embeddedReferences, setEmbeddedReferences] = useState<Record<string, EmbeddedReferenceResult>>({});
  const [ieTruthByNode, setIeTruthByNode] = useState<Record<string, CapturedIeTruth>>({});
  const [ieTruthGeneration, setIeTruthGeneration] = useState<Record<string, { status: 'running' | 'done' | 'error' | 'unavailable'; error?: string }>>({});
  const showDecoder = fullDecode ?? localDecoder;
  const setShowDecoder = (value: boolean) => { setLocalDecoder(value); onFullDecodeChange?.(value); };
  const capture = useMemo(() => step.capture && sharedPcapUrl && step.capture.evidenceKind !== 'native_rrc_endpoint_records'
    ? { ...step.capture, sourcePcapUrl: versionedPcapUrl ?? sharedPcapUrl }
    : step.capture, [step.capture, sharedPcapUrl, versionedPcapUrl]);
  const capturedFields = useMemo(() => capturedMessageFields(capture?.fields || [], capture?.readingFieldIds),
    [capture?.fields, capture?.readingFieldIds]);
  const templateFields = useMemo(() => capture?.templateFieldIds?.length
    ? capturedMessageFields(capturedFields, capture.templateFieldIds) : [],
  [capturedFields, capture?.templateFieldIds]);
  const showTemplateFields = templateOnly && !showDecoder && !revealField && templateFields.length > 0;
  const body = capturedFields.filter(field => /^JSON payload\b/i.test(field.label));
  const fields = showDecoder ? capture?.fields || []
    : showTemplateFields ? templateFields : capturedFields.filter(field => !body.length || /^JSON payload\b/i.test(field.label));
  const referenceStep = useMemo<MessageStep>(
    () => withoutUnpublishedDemoIdentity(step.truthContext ? { ...step, ...step.truthContext } : step),
    [step],
  );
  const referenceKey = JSON.stringify([
    publicCaseId, step.id, referenceStep.messageId, referenceStep.protocol, referenceStep.messageName,
    referenceStep.source, referenceStep.target, referenceStep.primary_ref,
    capture?.captureId, capture?.pcapSha256, capture?.messageIds, capture?.frames,
    capture?.decoderOccurrence, detailUrls,
  ]);
  const truthSession = useMemo(() => ({
    active: false, controller: new AbortController(), queue: Promise.resolve() as Promise<void>,
    attempted: new Set<string>(), cachePending: new Set<string>(),
    providerUnavailable: '',
  }), [referenceKey]);
  useEffect(() => {
    truthSession.active = true;
    // React StrictMode may replay an effect with the same memoized session.
    if (truthSession.controller.signal.aborted) truthSession.controller = new AbortController();
    return () => {
      truthSession.active = false;
      truthSession.controller.abort();
      truthSession.attempted.clear();
      truthSession.cachePending.clear();
    };
  }, [truthSession]);
  const embeddedMessageScopes = useMemo(
    () => findEmbeddedNasMessageScopes(capturedFields, referenceStep),
    [capturedFields, referenceStep],
  );
  const embeddedScopeKey = (scope: typeof embeddedMessageScopes[number]) => JSON.stringify([
    referenceKey, scope.nodeIds, scope.protocol, scope.messageName, scope.source, scope.target,
  ]);
  const referenceResolved = referenceForStep?.key === referenceKey;
  const currentReference = referenceResolved ? referenceForStep.value : null;
  const canLoadDocumentation = !decodePending || decodeError;
  // Resolve captured messages against a unique library identity before loading standard IE definitions.
  useEffect(() => {
    if (!canLoadDocumentation || !capture || referenceResolved) return;
    let cancelled = false;
    setReferenceStatus('loading');
    void loadMessageLibraryIndex().then(index => {
      if (cancelled) return;
      const matches = findMessageLibraryCandidates(referenceStep, index);
      if (matches.length !== 1) {
        setReferenceForStep({ key: referenceKey, value: null });
        setReferenceStatus(matches.length ? 'ambiguous' : 'unmatched');
        return;
      }
      return loadMessageDetail(matches[0].id).then(value => {
        if (cancelled) return;
        setReferenceForStep({ key: referenceKey, value });
        setReferenceStatus('ready');
      });
    }).catch(() => {
      if (cancelled) return;
      setReferenceForStep({ key: referenceKey, value: null });
      setReferenceStatus('error');
    });
    return () => { cancelled = true; };
  }, [canLoadDocumentation, capture, referenceKey, referenceResolved, referenceAttempt, referenceStep]);
  useEffect(() => {
    if (!canLoadDocumentation || !capture || !embeddedMessageScopes.length) {
      setEmbeddedReferences({});
      return;
    }
    let cancelled = false;
    const keys = new Set(embeddedMessageScopes.map(embeddedScopeKey));
    setEmbeddedReferences(current => ({
      ...Object.fromEntries(Object.entries(current).filter(([key]) => keys.has(key))),
      ...Object.fromEntries([...keys].map(key => [key, { status: 'loading' as const, reference: null }])),
    }));
    void loadMessageLibraryIndex().then(async index => {
      const resolved = await Promise.all(embeddedMessageScopes.map(async scope => {
        const key = embeddedScopeKey(scope);
        const candidates = findMessageLibraryCandidates({
          protocol: scope.protocol,
          messageName: scope.messageName,
          source: scope.source,
          target: scope.target,
          capture: undefined,
        }, index);
        if (!candidates.length) return [key, { status: 'unmatched', reference: null }] as const;
        if (candidates.length !== 1) return [key, { status: 'ambiguous', reference: null }] as const;
        try {
          const reference = await loadMessageDetail(candidates[0].id);
          return [key, { status: 'ready', reference }] as const;
        } catch {
          return [key, { status: 'error', reference: null }] as const;
        }
      }));
      if (!cancelled) setEmbeddedReferences(Object.fromEntries(resolved));
    }).catch(() => {
      if (!cancelled) setEmbeddedReferences(Object.fromEntries([...keys].map(key => [key, { status: 'error', reference: null }])));
    });
    return () => { cancelled = true; };
  }, [canLoadDocumentation, capture, embeddedMessageScopes, referenceKey]);
  const truthIeTree = useMemo(
    () => currentReference ? [...currentReference.mandatoryIEs, ...currentReference.optionalIEs] : [],
    [currentReference],
  );
  const ieTruthResolutionReady = (referenceStatus === 'ready' && Boolean(currentReference))
    || (referenceResolved && !currentReference && ['unmatched', 'ambiguous'].includes(referenceStatus));
  const embeddedTruthScopes = useMemo(() => embeddedMessageScopes.flatMap(scope => {
    const result = embeddedReferences[embeddedScopeKey(scope)];
    if (!result?.reference) return [];
    return [{
      nodeIds: scope.nodeIds,
      truth: [...result.reference.mandatoryIEs, ...result.reference.optionalIEs],
      primaryRef: result.reference.primary_ref,
    }];
  }), [embeddedMessageScopes, embeddedReferences, referenceKey]);
  const unmatchedIeTargets = useMemo<IeTruthTarget[]>(() => {
    const targets: IeTruthTarget[] = [];
    const skippedNasPaths = embeddedMessageScopes.map(scope => scope.skipNodeIds);
    if (ieTruthResolutionReady) {
      const context: IeTruthContext = {
        referenceKey,
        protocol: currentReference?.protocol || referenceStep.protocol,
        messageName: currentReference?.messageName || referenceStep.messageName,
        messageId: currentReference?.id || referenceStep.messageId,
        source: currentReference?.source || referenceStep.source,
        target: currentReference?.target || referenceStep.target,
        primary_ref: currentReference?.primary_ref || referenceStep.primary_ref,
      };
      targets.push(...findMissingCapturedIeTruthNodes(capturedFields, truthIeTree, {
        skipNodePaths: skippedNasPaths,
      }).map(target => ({ ...target, truthContext: context })));
    }
    for (const scope of embeddedMessageScopes) {
      const result = embeddedReferences[embeddedScopeKey(scope)];
      if (!result || result.status === 'loading') continue;
      const reference = result.reference;
      const context: IeTruthContext = {
        referenceKey: JSON.stringify([referenceKey, 'embedded-nas', scope.nodeIds, reference?.id]),
        protocol: reference?.protocol || scope.protocol,
        messageName: reference?.messageName || scope.messageName,
        messageId: reference?.id,
        source: reference?.source || scope.source,
        target: reference?.target || scope.target,
        primary_ref: reference?.primary_ref,
      };
      const truth = reference ? [...reference.mandatoryIEs, ...reference.optionalIEs] : [];
      targets.push(...findMissingCapturedIeTruthNodes(scope.node.type === 'container' ? scope.node.children : [], truth, {
        pathPrefix: scope.path,
        nodeIdPrefix: scope.nodeIds,
        skipNodePaths: embeddedMessageScopes.filter(other => other.nodeIds.length > scope.nodeIds.length
          && scope.nodeIds.every((id, index) => other.nodeIds[index] === id)).map(other => other.nodeIds),
      }).map(target => ({ ...target, truthContext: context })));
    }
    return targets;
  }, [capturedFields, currentReference, embeddedMessageScopes, embeddedReferences, ieTruthResolutionReady,
    referenceKey, referenceStep, truthIeTree]);
  const currentIeTruth = unmatchedIeTargets
    .map(target => ieTruthByNode[ieTruthCacheKey(target.truthContext.referenceKey, target.nodeIds)])
    .filter((truth): truth is CapturedIeTruth => Boolean(truth));
  const displayFields = useMemo(
    () => applyCapturedIeTruth(
      mergeCapturedIeTruthAtPaths(mergeCapturedIeTreeWithTruth(fields, truthIeTree, undefined,
        embeddedMessageScopes.map(scope => scope.nodeIds)), embeddedTruthScopes),
      currentIeTruth,
    ),
    [fields, truthIeTree, embeddedMessageScopes, embeddedTruthScopes, currentIeTruth],
  );
  const previewFields = useMemo(() => showDecoder ? displayFields : capturedIeReadingTree(displayFields), [displayFields, showDecoder]);
  const revealPath = useMemo(() => {
    if (!revealField) return;
    if ('path' in revealField) return revealField.path;
    if (detailUrl && !decoded[detailUrl]) return;
    const options = descriptionFieldOptions(capture?.fields ?? []).filter(option => option.path.at(-1) === revealField.fieldId);
    return options.length === 1 ? options[0].path : undefined;
  }, [revealField, detailUrl, decoded, capture?.fields]);
  const revealSource = revealPath && !resolveDescriptionField(capturedFields, revealPath)
    ? capture?.fields ?? capturedFields : capturedFields;
  const renderedReveal = useMemo(() => {
    const path = revealPath && renderedDescriptionFieldPath(revealSource, previewFields, revealPath);
    return path ? { path } : undefined;
  }, [revealPath, revealSource, previewFields]);
  useEffect(() => {
    if (revealPath && !showDecoder && !renderedReveal && resolveDescriptionField(revealSource, revealPath)) {
      setLocalDecoder(true);
      onFullDecodeChange?.(true);
    }
  }, [revealPath, showDecoder, revealSource, renderedReveal, onFullDecodeChange]);
  const fieldNotesByPath = useMemo(() => {
    const result = new Map<string, FlowNote[]>();
    for (const note of fieldNotes ?? []) {
      const path = note.annotation.fieldPath && renderedDescriptionFieldPath(capturedFields, previewFields, note.annotation.fieldPath);
      if (!path) continue;
      const key = JSON.stringify(path);
      result.set(key, [...(result.get(key) ?? []), note]);
    }
    return result;
  }, [capturedFields, fieldNotes, previewFields]);
  const generateIeTruth = useCallback((target: IeTruthTarget) => {
    const key = ieTruthCacheKey(target.truthContext.referenceKey, target.nodeIds);
    if (preparedOnly || !truthSession.active || truthSession.attempted.has(key)) return Promise.resolve();
    truthSession.attempted.add(key);
    setIeTruthGeneration(current => ({ ...current, [key]: { status: 'running' } }));
    const signal = truthSession.controller.signal;
    const run = async () => {
      if (!truthSession.active || signal.aborted) return;
      if (truthSession.providerUnavailable) {
        setIeTruthGeneration(current => ({ ...current, [key]: { status: 'error', error: truthSession.providerUnavailable } }));
        return;
      }
      try {
        const response = await fetch('/api/messages/ai/ie-truth', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(ieTruthRequest(target)),
          signal,
        });
        const result = await response.json().catch(() => null) as Record<string, unknown> | null;
        if (!truthSession.active || signal.aborted) return;
        if (!response.ok || result?.status !== 'truth' || !Array.isArray(result.fields)) {
          const message = typeof result?.message === 'string' ? result.message : typeof result?.error === 'string' ? result.error : `IE Truth generation failed (HTTP ${response.status})`;
          if (result?.error === 'provider_unavailable') truthSession.providerUnavailable = message;
          throw new Error(message);
        }
        const truth = result as unknown as CapturedIeTruth;
        setIeTruthByNode(current => ({ ...current, [key]: truth }));
        setIeTruthGeneration(current => ({ ...current, [key]: { status: 'done' } }));
      } catch (error) {
        if (!truthSession.active || signal.aborted) return;
        setIeTruthGeneration(current => ({
          ...current,
          [key]: { status: 'error', error: error instanceof Error ? error.message : String(error) },
        }));
      }
    };
    const task = truthSession.queue.then(run, run);
    truthSession.queue = task.then(() => undefined, () => undefined);
    return task;
  }, [preparedOnly, truthSession]);

  useEffect(() => {
    if (!ieTruthResolutionReady) return;
    const pending = unmatchedIeTargets.filter(target => {
      const key = ieTruthCacheKey(target.truthContext.referenceKey, target.nodeIds);
      return !truthSession.attempted.has(key) && !truthSession.cachePending.has(key);
    });
    if (!pending.length) return;
    pending.forEach(target => truthSession.cachePending.add(ieTruthCacheKey(target.truthContext.referenceKey, target.nodeIds)));
    const signal = truthSession.controller.signal;
    void (async () => {
      let cached: Array<CapturedIeTruth | null> = [];
      try {
        const response = await fetch('/api/messages/ai/ie-truth/batch', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ requests: pending.map(ieTruthRequest), ...(preparedOnly ? { prepared_only: true } : {}) }),
          signal,
        });
        const result = await response.json();
        if (response.ok && Array.isArray(result.results) && result.results.length === pending.length) cached = result.results;
      } catch { /* Published reading stays read-only even when the batch reader fails. */ }
      if (!truthSession.active || signal.aborted) return;
      const loaded: Record<string, CapturedIeTruth> = {};
      const states: Record<string, { status: 'done' | 'unavailable' }> = {};
      pending.forEach((target, index) => {
        const key = ieTruthCacheKey(target.truthContext.referenceKey, target.nodeIds);
        truthSession.cachePending.delete(key);
        const truth = cached[index];
        if (truth?.status === 'truth' && Array.isArray(truth.fields)
          && (!preparedOnly || isCompletePreparedCapturedIeTruth(truth, target))) {
          truthSession.attempted.add(key);
          loaded[key] = truth;
          states[key] = { status: 'done' };
        } else if (preparedOnly) {
          truthSession.attempted.add(key);
          states[key] = { status: 'unavailable' };
        } else {
          void generateIeTruth(target);
        }
      });
      if (Object.keys(loaded).length) setIeTruthByNode(current => ({ ...current, ...loaded }));
      if (Object.keys(states).length) setIeTruthGeneration(current => ({ ...current, ...states }));
    })();
  }, [generateIeTruth, ieTruthResolutionReady, preparedOnly, unmatchedIeTargets, truthSession]);

  const preparedTruthUnavailable = preparedOnly && unmatchedIeTargets.some(target =>
    ieTruthGeneration[ieTruthCacheKey(target.truthContext.referenceKey, target.nodeIds)]?.status === 'unavailable',
  );

  const failedIeTruthTargets = unmatchedIeTargets.filter(target =>
    ieTruthGeneration[ieTruthCacheKey(target.truthContext.referenceKey, target.nodeIds)]?.status === 'error',
  );
  const generatingIeTruthCount = unmatchedIeTargets.filter(target =>
    ieTruthGeneration[ieTruthCacheKey(target.truthContext.referenceKey, target.nodeIds)]?.status === 'running',
  ).length;
  if (!capture) return null;
  const specReference = resolveSpecReference(currentReference?.primary_ref ?? referenceStep.primary_ref);
  const logEvidence = capture.logEvidence;
  const isLog = capture.transport === 'software-log';
  const isNrRadio = capture.transport === 'NR radio';
  const isNativeRadio = capture.evidenceKind === 'native_rrc_endpoint_records';
  const nativeRadio = capture.nativeRadio;
  const macEvidence = capture.macEvidence;
  const isMac = capture.transport === 'software-mac-trace';
  const isLteMac = capture.transport === 'software-lte-mac-trace' || capture.evidenceBasis === 'lte_mac_pcch_paging_audit';
  const f1Evidence = capture.f1Evidence;
  const isLteRrc = capture.evidenceBasis?.startsWith('lte_mac_');
  const isRedactedReceipt = capture.evidenceKind === 'redacted_receipt';
  const isAppserverReceipt = isApplicationReceiptKind(capture.evidenceKind);
  const applicationReceiptLabel = capture.evidenceKind === 'application_receipt' ? 'Application receipt' : 'AppServer receipt';
  const isReceipt = isRedactedReceipt || isAppserverReceipt;
  const isUserPlane = capture.evidenceKind === 'user_plane_pcap';
  const isSeparateSourceEvidence = isReceipt || isUserPlane || isNativeRadio;
  const highlights = captureHighlights(step);
  const httpInfo = httpMessageInfo(step);
  const endpoint = (ip: string, port: string) => `${ip.includes(':') ? `[${ip}]` : ip}${port ? `:${port}` : ''}`;
  const capturedRoute = isNrRadio ? capture.transport
    : `${capture.transport} · ${endpoint(capture.srcIp, capture.srcPort)} → ${endpoint(capture.dstIp, capture.dstPort)}`;
  const rotationSources = capture.rotationSources ?? [];
  const rotationLinks = !!rotationSources.length && <ul className="w-full space-y-1 py-1 text-xs text-slate-600" aria-label="Original capture parts">
    {rotationSources.map(part => <li key={part.part} className="break-words">
      <a className="inline-flex items-center gap-1 text-blue-700 hover:underline" href={part.url}>
        <Download className="h-3.5 w-3.5 shrink-0" />{part.filename}
      </a>
      {' · '}part {part.part} · {part.frames.length === 1 ? 'frame' : 'frames'} {part.frames.join(', ')}
    </li>)}
  </ul>;
  const fieldLink = (text: string, fieldId: string) => <button type="button"
    className="break-words text-left text-blue-700 hover:underline focus-visible:ring-2 focus-visible:ring-blue-500"
    onClick={() => setTemplateReveal({ key: revealKey, fieldId })}>{text}</button>;
  return <div className="capture-parameters min-w-0" data-documentation-status={referenceResolved ? referenceStatus : 'loading'}
    onClickCapture={event => {
      const link = (event.target as HTMLElement).closest<HTMLAnchorElement>('a[href]');
      const url = link?.getAttribute('href');
      if (!url || !isPrivateCaptureUrl(url)) return;
      event.preventDefault(); setDownloadError('');
      const part = rotationSources.find(source => source.url === url);
      void downloadPrivateCapture(url, token, part?.format || capture.fileFormat || 'pcap', part?.filename)
        .catch(error => setDownloadError(error instanceof Error ? error.message : 'Original capture unavailable.'));
    }}>
    {downloadError && <p role="alert" className="py-2 text-xs text-red-800">{downloadError}</p>}
    {!!capture.templateMatches?.length && <details className="my-2 border-y border-slate-200 px-2 py-1.5 text-xs text-slate-700">
      <summary className="cursor-pointer font-medium focus-visible:ring-2 focus-visible:ring-blue-500">Analysis matches ({capture.templateMatches.length})</summary>
      {capture.templateMatches.map((match, index) => <section key={`${match.rule}:${match.fieldId}:${index}`} className="space-y-1 border-b border-slate-200 py-2 last:border-b-0">
        <p>{fieldLink(match.title, match.fieldId)} · frame {match.frame}{match.category && ` · ${match.category}`}{match.bookmark && ' · Bookmark'}{match.hidden && ' · Hidden by template'}</p>
        {match.endpoints && <p>{fieldLink(match.endpoints[0].text, match.endpoints[0].fieldIds[0])} → {fieldLink(match.endpoints[1].text, match.endpoints[1].fieldIds[0])}</p>}
        {!!match.parameters.length && <ul className="space-y-0.5">
          {match.parameters.map((item, i) => <li key={i}>{fieldLink(item.text, item.fieldIds.at(-1)!)}</li>)}
        </ul>}
        {match.remarks.map((item, i) => <p key={i}>{match.category ? 'Analysis note' : 'Template remark'} · {fieldLink(item.text, item.fieldIds[0])}</p>)}
      </section>)}
    </details>}
    {decodePending && decodeError && <div className="flex flex-wrap items-center gap-x-2 py-2 text-xs text-slate-600">
      <p role="alert">Capture fields could not be loaded.</p>
      <button type="button" className="min-h-8 rounded px-1 text-blue-700 underline focus-visible:outline-blue-700"
        onClick={retryDecode}>Retry capture fields</button>
    </div>}
    {decodePending && !decodeError && showLoading && <div role="status" className="py-2 text-xs text-slate-600">
      <p>Loading capture fields…</p>
      {!capturedFields.length && <div aria-hidden="true" className="mt-2 space-y-3 rounded-md border border-slate-200 px-3 py-3">
        <div className="h-2 w-2/3 rounded bg-slate-200" />
        <div className="h-2 w-1/2 rounded bg-slate-100" />
        <div className="h-2 w-3/5 rounded bg-slate-100" />
      </div>}
    </div>}
    {externalReveal && 'path' in externalReveal && capture?.assetId && detailUrl && decoded[detailUrl]
      && !resolveDescriptionField(capturedFields, externalReveal.path) &&
      <p role="status" className="py-2 text-xs text-slate-600">Referenced field unavailable in this capture revision.</p>}
    <div>
          {capturedFields.length > 0 && <div className="capture-parameters-heading">
          <h3><FileText aria-hidden="true" />{showDecoder ? 'Full protocol decode' : showTemplateFields ? 'Template fields' : body.length ? 'Message body' : 'Message parameters'}</h3>
          <div className="capture-parameters-actions flex flex-wrap items-center gap-x-2 gap-y-1">
            {templateFields.length > 0 && !showDecoder && !revealField && <label className="flex items-center gap-1 text-xs text-slate-600">
              <input type="checkbox" checked={showTemplateFields} onChange={event => setTemplateOnly(event.target.checked)} />
              Template fields only
            </label>}
            <button type="button" onClick={() => setShowDecoder(!showDecoder)} className="workspace-button capture-decode-toggle" aria-pressed={showDecoder}>
              {showDecoder ? <ArrowLeft aria-hidden="true" /> : <Braces aria-hidden="true" />}
              <span>{showDecoder ? 'Return to message IEs' : 'View full decode'}</span>
            </button>
          </div>
        </div>}
        {previewFields.length > 0 && <div className={showDecoder ? 'capture-ie-card capture-ie-card--decoder' : 'capture-ie-card'}>
          <IERenderer key={(continuityKey ?? step.id) + (showDecoder ? '-decoder' : '-body')} data={previewFields} detailView={showDecoder} animateChanges={Boolean(continuityKey)} readOnly specReference={specReference} onOpenSpec={onOpenSpec} revealField={renderedReveal}
            renderFieldNote={onOpenFieldNote && fieldNotesByPath.size ? (path, label) => {
              const key = JSON.stringify(path);
              const notes = fieldNotesByPath.get(key);
              if (!notes) return null;
              return <button type="button" data-field-note-path={key} className="mx-1 inline-flex h-6 shrink-0 items-center gap-1 rounded px-1 text-blue-700 hover:bg-blue-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
                aria-label={notes.length === 1 ? `Read case note for ${label}` : `Read ${notes.length} case notes for ${label}`} title={notes.length === 1 ? notes[0].title : `${notes.length} case notes`} onClick={event => onOpenFieldNote(notes[0], event.currentTarget)}>
                <MessageSquare aria-hidden="true" className="h-3.5 w-3.5" />{notes.length > 1 && <span>{notes.length}</span>}
              </button>;
            } : undefined} />
        </div>}
        {preparedTruthUnavailable && <p role="status" className="mt-2 text-xs text-slate-500">Some IE explanations are not available yet. Recorded fields remain readable.</p>}
        {generatingIeTruthCount > 0 && <p role="status" className="mt-2 text-xs text-slate-500">Generating Truth for {generatingIeTruthCount} IEs…</p>}
        {failedIeTruthTargets.length > 0 && truthSession.providerUnavailable && <section aria-label="IE Truth generation status" className="mt-2 flex items-start justify-between gap-2 text-xs text-slate-600">
          <p role="alert">{truthSession.providerUnavailable}</p>
          <button type="button" aria-label="Retry IE explanations" className="inline-flex shrink-0 items-center gap-1 rounded px-2 py-1 text-blue-700 hover:bg-blue-50" onClick={() => {
            truthSession.providerUnavailable = '';
            for (const target of failedIeTruthTargets) {
              truthSession.attempted.delete(ieTruthCacheKey(target.truthContext.referenceKey, target.nodeIds));
              void generateIeTruth(target);
            }
          }}><RefreshCw className="h-3.5 w-3.5" />Retry</button>
        </section>}
        {failedIeTruthTargets.length > 0 && !truthSession.providerUnavailable && <section aria-label="IE Truth generation status" className="mt-2 space-y-1">
          <p role="alert" className="text-xs text-red-700">Truth could not be generated for some IEs.</p>
          {failedIeTruthTargets.map(target => {
            const key = ieTruthCacheKey(target.truthContext.referenceKey, target.nodeIds);
            const error = ieTruthGeneration[key]?.error;
            return <div key={key} className="flex items-center justify-between gap-2 text-xs text-slate-600">
              <div className="min-w-0 flex-1">
                <span className="block truncate">{target.node.displayLabel || target.node.label}</span>
                {error && <details className="mt-1 text-[11px] text-slate-500">
                  <summary className="cursor-pointer">View reason</summary>
                  <p className="mt-1 break-words">{error}</p>
                </details>}
              </div>
              <button
                type="button"
                aria-label={`Regenerate IE Truth for ${target.node.label}`}
                title={error || 'Regenerate IE Truth'}
                onClick={() => {
                  truthSession.providerUnavailable = '';
                  truthSession.attempted.delete(key);
                  setIeTruthGeneration(current => {
                    const next = { ...current };
                    delete next[key];
                    return next;
                  });
                  void generateIeTruth(target);
                }}
                className="inline-flex shrink-0 items-center gap-1 rounded px-2 py-1 text-blue-700 hover:bg-blue-50"
              >
                <RefreshCw className="h-3.5 w-3.5" />Retry
              </button>
            </div>;
          })}
        </section>}
        {referenceStatus === 'loading' && <p role="status" className="mt-3 text-xs text-slate-500">Looking up message documentation and standard IEs…</p>}
        {referenceStatus === 'error' && <p role="status" className="mt-3 text-xs text-slate-600">The message library is unavailable.<button type="button" className="ml-2 text-blue-700 hover:underline" onClick={() => { setReferenceForStep(value => value?.key === referenceKey ? null : value); setReferenceStatus('idle'); setReferenceAttempt(value => value + 1); }}>Reload</button></p>}
        {(!compactRecordedDetails || currentReference || referenceStep.messageFacts) && <MessageDocumentation message={{
          summary: currentReference?.summary || referenceStep.summary,
          steps: currentReference?.steps || referenceStep.steps,
          description: currentReference?.description || referenceStep.description,
          primary_ref: currentReference?.primary_ref ?? referenceStep.primary_ref,
          messageFacts: referenceStep.messageFacts ?? currentReference?.messageFacts,
        }} onOpenSpec={onOpenSpec} collapsed={documentationCollapsed} sourceNote={referenceStep.messageFacts || currentReference ? undefined
          : referenceStatus === 'unmatched' ? 'Capture notes · no matching message library definition.'
          : referenceStatus === 'ambiguous' ? 'Capture notes · multiple message library definitions match; no reference selected.'
          : referenceStatus === 'error' ? 'Capture notes · message library unavailable.'
          : 'Capture notes · message library lookup pending.'} />}
        {capture.radioBearer && <p className="mt-3 break-words text-xs text-slate-700">{radioBearerLabel(capture.radioBearer)}</p>}
        {capture.nodeParticipants && <div className="mt-3 space-y-1 break-words text-xs text-slate-600">
          {Object.values(capture.nodeParticipants).map((node, index) =>
            (node.evidence || node.observedSocket || node.declaration || isNrRadio && node.reason || node.reason === 'Conflicting node evidence') && <div key={index}>
              {node.reason === 'Transport endpoints unavailable' ? node.role || node.label : node.label}
              {node.observedIdentity && node.observedIdentity.host !== node.label && ' · ' + node.observedIdentity.host}
              {node.evidence && <> · {node.evidence.basis}
                {node.evidence.downlink
                  ? <> · uplink frames {node.evidence.peerFrame}, {node.evidence.frame}
                    {' · downlink frames '}{node.evidence.downlink.frame}, {node.evidence.downlink.peerFrame}</>
                  : <> · frame {node.evidence.frame}{node.evidence.peerFrame !== undefined ? ', ' + node.evidence.peerFrame : ''}</>}
              </>}
              {node.procedureRole ? ' · ' + node.procedureRole.name : ''}
              {node.observedSocket && node.observedSocket.label !== node.label
                ? <> · {fieldLink(node.observedSocket.transport + (node.observedSocket.carrier ? ' carrier ' : ' ') + node.observedSocket.label, node.observedSocket.fieldIds[1])}</> : ''}
              {node.observedNodeId
                ? ' · ' + (node.observedNodeId.kind || 'PFCP Node ID') + ' ' + node.observedNodeId.value + ' · frame ' + node.observedNodeId.frame
                : step.protocol === 'PFCP' && node.observedSocket ? ' · PFCP Node ID unresolved'
                  : step.protocol === 'X2AP' && node.role === 'eNB' ? ' · Global eNB ID unresolved'
                    : step.protocol === 'XNAP' && node.role ? ' · Global NG-RAN Node ID unresolved' : ''}
              {node.roleEvidence && <> · {node.role} · {node.roleEvidence.basis}
                {node.roleEvidence.downlink
                  ? <> · uplink frames {node.roleEvidence.peerFrame}, {node.roleEvidence.frame}
                    {' · downlink frames '}{node.roleEvidence.downlink.frame}, {node.roleEvidence.downlink.peerFrame}</>
                  : <> · frame {node.roleEvidence.frame}{node.roleEvidence.peerFrame !== undefined ? ', ' + node.roleEvidence.peerFrame : ''}</>}
              </>}
              {node.declaration ? ' · ' + node.declaration.filename : ''}{node.reason === 'Transport endpoints unavailable' ? ' · Device instance unknown' : node.reason ? ' · ' + node.reason : ''}
            </div>)}
          {capture.sipParticipants?.caller && <div>SIP From · {capture.sipParticipants.caller}</div>}
          {capture.icmpQueryPeer && <div>
            {capture.icmpQueryPeer.kind === 'request' ? 'ICMP request' : 'ICMP reply'} · frame {capture.icmpQueryPeer.frame}
          </div>}
          {capture.sctpAddressChangePeer && <div>
            {capture.sctpAddressChangePeer.kind === 'request' ? 'SCTP address change' : 'SCTP address change ACK'} · frame {capture.sctpAddressChangePeer.frame}
          </div>}
          {capture.icmpQuotedEndpoints && <div>
            Quoted IP packet · {capture.icmpQuotedEndpoints.source.address} → {capture.icmpQuotedEndpoints.target.address}
          </div>}
          {capture.sipParticipants?.callee && <div>SIP To · {capture.sipParticipants.callee}</div>}
          {capture.sipParticipants?.requestHop && <div>
            Request endpoints · {capture.sipParticipants.requestHop.source.label} → {capture.sipParticipants.requestHop.target.label}
          </div>}
          {!capture.sipParticipants?.requestHop && capture.sipParticipants?.cancelHop && <div>
            CANCEL · {capture.sipParticipants.cancelHop.source.label} → {capture.sipParticipants.cancelHop.target.label}
          </div>}
          {capture.sipParticipants?.cancelledRequest && <div>
            CANCEL targets INVITE · frame {capture.sipParticipants.cancelledRequest.frame}
          </div>}
          {capture.sipParticipants?.forwarder && <div>
            Request forwarded by {capture.sipParticipants.forwarder.sent.label} · frames {capture.sipParticipants.forwarder.received.frame}, {capture.sipParticipants.forwarder.sent.frame}
          </div>}
          {capture.sipParticipants?.responseSender && <div>
            Response sender · {capture.sipParticipants.responseSender.socket?.label ?? capture.sipParticipants.responseSender.label} · {capture.sipParticipants.responseSender.status}
            {capture.sipParticipants.responseSender.socket && !capture.sipParticipants.responseSender.label.startsWith('Unknown ')
              ? ' · ' + capture.sipParticipants.responseSender.label : ''}
          </div>}
          {capture.sipDiagnostic && <div>
            Error origin · {capture.sipDiagnostic.origin?.sender ?? capture.sipDiagnostic.function} · frame {capture.sipDiagnostic.origin?.frame ?? capture.frames[0]}
          </div>}
        </div>}
        {compactRecordedDetails ? <div className="capture-recorded-source">
          <div className="capture-recorded-source-meta">
          {typeof capture.relativeTime === 'number' && Number.isFinite(capture.relativeTime) && <span>+{Number(capture.relativeTime.toFixed(3))} s</span>}
          {isNativeRadio && nativeRadio && <span>UE log line {nativeRadio.ueLine} · eNB log line {nativeRadio.ranLine}</span>}
          {!!capture.frames.length && <span>{isLog ? 'Lines' : 'Frame'} {capture.frames.join(', ')}</span>}
          {!isSeparateSourceEvidence && !isLog && !isMac && !isLteMac && <span>{capturedRoute}</span>}
          </div>
          <div className="capture-recorded-source-links">
          {isRedactedReceipt ? <span>Original PCAP unavailable</span> : !isAppserverReceipt && !isNativeRadio && (!isUserPlane || !!capture.sourcePcapUrl) && <a className="inline-flex items-center gap-1 text-blue-700 hover:underline" target={sharedPcapUrl ? "_blank" : undefined} rel={sharedPcapUrl ? "noopener" : undefined} href={isLteMac ? '/api/lab/runs/' + encodeURIComponent(capture.captureId) + '/lte-mac/source' : isLteRrc ? '/api/lab/runs/' + encodeURIComponent(capture.captureId) + '/lte-rrc/source' : f1Evidence ? '/api/lab/runs/' + encodeURIComponent(capture.captureId) + '/f1/source' : isLog || isMac ? '/api/lab/runs/' + encodeURIComponent(capture.captureId) + (isMac ? '/mac/source' : '/radio/source') : isUserPlane ? capture.sourcePcapUrl : capture.sourcePcapUrl || '/api/lab/captures/' + encodeURIComponent(capture.captureId) + '/source-pcap'}><Download className="h-3.5 w-3.5" />{isLog ? 'Original UE log' : isLteMac ? 'Original LTE MAC trace' : isMac ? 'Original MAC trace' : selectedPcap ? 'Selected PCAP' : rotationSources.length ? 'Joined capture' : 'Original PCAP'}</a>}
          {!isSeparateSourceEvidence && frameMapLink}
          {!isSeparateSourceEvidence && capture.completePcapUrl && <a className="text-blue-700 hover:underline" href={capture.completePcapUrl}>Complete PCAPNG</a>}
          {rotationLinks}
          </div>
        </div> : <details className="capture-source-details">
          <summary>Capture source and key details</summary>
          <div className="capture-source-content">
    <div className="flex flex-wrap items-center justify-between gap-2">
      {isNativeRadio ? <span className="inline-flex items-center gap-1.5 py-2 text-xs font-medium text-slate-600">Native UE/eNB endpoint logs · no packet frame number</span> : isRedactedReceipt ? <span className="inline-flex items-center gap-1.5 py-2 text-xs font-medium text-slate-600">Redacted receipt · original PCAP deleted</span> : isAppserverReceipt ? <span className="inline-flex items-center gap-1.5 py-2 text-xs font-medium text-slate-600">{applicationReceiptLabel} · separate record, no signaling frame number</span> : isUserPlane ? <span className="inline-flex items-center gap-1.5 py-2 text-xs font-medium text-slate-600">User-plane PCAP · independent frame numbers</span> : <a className="inline-flex items-center gap-1.5 py-2 text-xs font-medium text-blue-700 hover:underline" href={isLteMac ? '/api/lab/runs/' + encodeURIComponent(capture.captureId) + '/lte-mac/source' : isLteRrc ? '/api/lab/runs/' + encodeURIComponent(capture.captureId) + '/lte-rrc/source' : f1Evidence ? '/api/lab/runs/' + encodeURIComponent(capture.captureId) + '/f1/source' : isLog || isMac ? '/api/lab/runs/' + encodeURIComponent(capture.captureId) + (isMac ? '/mac/source' : '/radio/source') : capture.sourcePcapUrl || '/api/lab/captures/' + encodeURIComponent(capture.captureId) + '/source-pcap'}><Download className="h-3.5 w-3.5" />{isLog ? 'Original UE log' : isLteMac ? 'Original LTE MAC trace' : isMac ? 'Original MAC trace' : selectedPcap ? 'Selected signaling PCAP' : rotationSources.length ? 'Joined capture' : 'Signaling PCAP for these frame numbers'}</a>}
      {!isSeparateSourceEvidence && frameMapLink}
      {!isSeparateSourceEvidence && capture.completePcapUrl && <a className="inline-flex items-center gap-1.5 py-2 text-xs font-medium text-blue-700 hover:underline" href={capture.completePcapUrl}><Download className="h-3.5 w-3.5" />Complete end-to-end PCAPNG</a>}
    </div>
    {rotationLinks}
    {capture.decoderOccurrence && <p className="py-1 text-xs text-slate-500">Decoder occurrence: {capture.decoderOccurrence.id}
      {capture.decoderOccurrence.byteOffset !== undefined && <> · byte offset {capture.decoderOccurrence.byteOffset}</>}
      {capture.decoderOccurrence.byteLength !== undefined && <> · length {capture.decoderOccurrence.byteLength}</>}
      {capture.decoderOccurrence.carrierId && <> · enclosing carrier {capture.decoderOccurrence.carrierId}</>}
    </p>}
    <details className="capture-evidence mb-3 mt-1 border-b border-slate-200">
      <summary className="flex cursor-pointer list-none flex-wrap items-center gap-x-2 gap-y-1 py-2 text-xs text-slate-600">
        <ChevronDown className="evidence-chevron h-3.5 w-3.5 shrink-0" />
        <span className="font-medium text-slate-700">{isNativeRadio ? 'Native RRC endpoint records' : isRedactedReceipt ? 'Redacted receipt evidence' : isAppserverReceipt ? applicationReceiptLabel + ' evidence' : isUserPlane ? 'User-plane PCAP evidence' : isLog ? 'RRC log evidence' : isLteMac ? 'LTE MAC-PCCH evidence' : isMac ? 'MAC byte decode evidence' : 'Capture evidence'}</span>
        {isNativeRadio ? <span className="text-slate-500">UE log line {nativeRadio?.ueLine} · eNB log line {nativeRadio?.ranLine}</span> : isRedactedReceipt ? <span className="text-slate-500">Private original PCAP deleted · frame numbers are scoped to this run</span> : isAppserverReceipt ? <span className="text-slate-500">Separate {applicationReceiptLabel.toLowerCase()} · no signaling frame numbers</span> : isUserPlane ? <span className="text-slate-500">Separate user-plane PCAP · frame numbers are independent of the signaling PCAP</span> : isLog ? <span className="text-slate-500">File order · not aligned to capture time</span> : <>
          {typeof capture.relativeTime === 'number' && Number.isFinite(capture.relativeTime) && <span className="whitespace-nowrap tabular-nums">+{capture.relativeTime.toFixed(6)} s</span>}
          <span className="min-w-0 text-slate-500 [overflow-wrap:anywhere]">{isLteMac || isMac ? 'Raw MAC frame ' : 'Frame '}{capture.frames.join(', ')}</span>
        </>}
      </summary>
      <div className="space-y-2 border-t border-slate-200 px-4 py-3 text-xs leading-relaxed text-slate-600 [overflow-wrap:anywhere]">
      <div>Logical endpoints: {step.source} → {step.target}{step.protocol === 'NAS-5GS' && capture.transport === 'SCTP' ? ' · N1 NAS over N2' : ''}</div>
      {capture.sourceCaseRefs?.map(reference => <div key={`${reference.sourceObjectId}:${reference.ordinal}`}>
        Ericsson source step {reference.ordinal}: {reference.name}<br />
        Signaling flow linked; IE-by-IE equivalence is not certified.
      </div>)}
      {f1Evidence && <div>F1 source frame bytes: offset {f1Evidence.frameByteOffset} · length {f1Evidence.frameByteLength} · frame SHA-256 {f1Evidence.frameSha256}<br />F1 byte SHA-256 {f1Evidence.f1PayloadSha256}<br />Decoded PDML SHA-256 {f1Evidence.decodedPdmlSha256}</div>}
      {isRedactedReceipt && <div>Evidence source: {capture.evidenceRef || 'redacted receipt'}{capture.evidenceSha256 ? ` · SHA-256 ${capture.evidenceSha256}` : ''}. Private original PCAP deleted.</div>}
      {isAppserverReceipt && <div>Evidence source: {capture.evidenceRef || applicationReceiptLabel}{capture.evidenceSha256 ? ` · SHA-256 ${capture.evidenceSha256}` : ''}. Application event record; no signaling frame number.</div>}
      {isUserPlane && <div>Evidence source: {capture.evidenceRef || 'user-plane.pcap'}{capture.pcapSha256 ? ` · PCAP SHA-256 ${capture.pcapSha256}` : ''}. User-plane PCAP frame numbers are independent of the signaling PCAP.</div>}
      {isNativeRadio && nativeRadio && <>
        <div>UE log: {nativeRadio.ueLog.path} · line {nativeRadio.ueLine} · SHA-256 {nativeRadio.ueLog.sha256}</div>
        <div>eNB log: {nativeRadio.ranLog.path} · line {nativeRadio.ranLine} · SHA-256 {nativeRadio.ranLog.sha256}</div>
        <div>Transmitted at {nativeRadio.transmittedAt} · received at {nativeRadio.receivedAt}</div>
        <div>RRC PDU: {nativeRadio.pduHex} · SHA-256 {nativeRadio.pduSha256}</div>
      </>}
      {capture.scpRelay && <div className="space-y-1">
        <div>SCP relay collapsed · the arrow marks the first transmission; the two hops below are the actual transmissions, timed at each hop's first frame:</div>
        {capture.scpRelay.hops.map((hop, index) => <div key={index}>
          {hop.source} → {hop.target} · Frame {hop.frames.join(', ')}
          {hop.relativeTime !== null && ` · +${hop.relativeTime.toFixed(6)} s`}<br />
          {hop.transport} · {endpoint(hop.srcIp, hop.srcPort)} → {endpoint(hop.dstIp, hop.dstPort)}
        </div>)}
      </div>}
      {!capture.scpRelay && !isLog && !isMac && !isLteMac && !isSeparateSourceEvidence && <div>Captured route: {capturedRoute}</div>}
      {!isLog && !isMac && !isLteMac && !isSeparateSourceEvidence && capture.pcapSha256 && <div>Frame-number source PCAP SHA-256: {capture.pcapSha256}</div>}
      {capture.completePcapUrl && !isSeparateSourceEvidence && <div>Message frame numbers refer to the source PCAP; the complete run PCAPNG uses a separate frame-number space. Use the downloaded file as the reference.{capture.completePcapSha256 ? ` Complete PCAPNG SHA-256: ${capture.completePcapSha256}` : ''}</div>}
      {isMac && macEvidence && <>
        <div>Original source: {macEvidence.sourceFile} · Frame {macEvidence.originalFrame}</div>
        <div>Original MAC SHA-256: {macEvidence.sourceSha256}</div>
        <div>Decoded copy: {macEvidence.derivedFile} · Frame {macEvidence.derivedFrame}</div>
        <div>Copy SHA-256: {macEvidence.derivedSha256}</div>
        <div>{macEvidence.timeBasis}</div>
        <div>UDP/IP in the copy is a synthetic wrapper for the decoder; message bytes come from the original MAC trace.</div>
        <a href={'/api/lab/runs/' + encodeURIComponent(capture.captureId) + '/mac/derived'} className="text-blue-700 hover:underline">Download decoded copy</a>
      </>}
      {isLteMac && macEvidence && <>
        <div>Original source: {macEvidence.sourceFile} · eNB transmit frame {macEvidence.originalFrame}</div>
        <div>Original eNB MAC SHA-256: {macEvidence.sourceSha256}</div>
        <div>UE peer: {macEvidence.derivedFile} · Frame {macEvidence.derivedFrame} · {macEvidence.derivedSha256}</div>
        <div>{macEvidence.timeBasis}</div>
        <div>This is MAC-PCCH evidence from an srsRAN software radio endpoint, not an over-the-air capture; the linked S1AP Paging message remains in the previous step.</div>
      </>}
      {isLog && logEvidence && <>
        <div>Source: {logEvidence.file} · lines {logEvidence.lineStart}–{logEvidence.lineEnd}</div>
        <div>Log SHA-256: {logEvidence.fileSha256}</div>
        <div>Message excerpt SHA-256: {logEvidence.excerptSha256}</div>
      </>}
      {step.protocol === 'NAS-5GS' && capture.transport === 'SCTP' && !isSeparateSourceEvidence && <div>Decoded from NGAP between gNB and AMF; this evidence comes from the N2 capture.</div>}
      {step.protocol === 'NAS-5GS' && isRedactedReceipt && <div>Redacted fields from the protected NAS request were checked against the MAC, direction, UE/AMF context, and case parameters; no SMF acceptance or subsequent resource signaling is present.</div>}
      {step.protocol === 'RRC' && <div>{isNativeRadio ? 'RRC PDU independently recorded at the same-run native UE and eNB endpoints.' : isLog ? 'ASN.1 decode log from an OAI RFsim software radio link, shown in UE log order.' : isMac ? 'Decoded MAC PDU from an OAI RFsim software radio link, not an over-the-air capture.' : /UERANSIM.*RLS/i.test(capture.encapsulation || '') ? 'RLS simulated radio link between UE and gNB, not a real over-the-air capture.' : 'RRC record; radio-link provenance is not specified in this capture metadata.'}</div>}
      {isLteMac && <div>MAC-LTE PCCH/P-RNTI evidence from an srsRAN 4G software radio endpoint; original bytes, CRC, and eNB-to-UE timing come from the retained MAC PCAP.</div>}
      {capture.encapsulation && <div>{capture.encapsulation}</div>}
      {capture.via && <div>via {capture.via}</div>}
      </div>
    </details>
    {capture.warnings.length > 0 && <details className="capture-warnings mb-3 text-xs leading-relaxed">
      <summary className="flex cursor-pointer list-none items-center gap-2 py-1.5 text-amber-800">
        <ChevronDown className="capture-warnings-chevron h-3.5 w-3.5 shrink-0" />
        <span className="font-medium">Evidence scope and limits</span>
        <span className="text-slate-500">{capture.warnings.length}</span>
      </summary>
      <div className="border-l-2 border-amber-200 py-1 pl-3 text-slate-600 [overflow-wrap:anywhere]">{capture.warnings.join(' · ')}</div>
    </details>}
    {capture.delegatedDiscovery && <section aria-label="Discovery and service request linkage" className="mb-3 rounded border border-blue-100 bg-blue-50/50 px-3 py-2 text-xs leading-relaxed text-slate-700 [overflow-wrap:anywhere]">
      {capture.discoveryProjection && <p className="mb-1 font-semibold">Current arrow: {step.source} → {step.target} (consumer view); captured route: {capture.discoveryProjection.source} → {capture.discoveryProjection.target}.</p>}
      <h3 className="font-semibold">SCP discovers {capture.delegatedDiscovery.targetNf} for {capture.delegatedDiscovery.requester}</h3>
      <p>Required service: {capture.delegatedDiscovery.service} · Selected endpoint: {capture.delegatedDiscovery.selectedEndpoint}</p>
      <p>Service request frames {capture.delegatedDiscovery.consumerFrames.join(', ')} → NRF query frames {capture.delegatedDiscovery.queryFrames.join(', ')} → NRF response frames {capture.delegatedDiscovery.responseFrames.join(', ')} → forwarded service request frames {capture.delegatedDiscovery.forwardedFrames.join(', ')}.</p>
      <p>In the query, requester-nf-type identifies the proxied consumer; SCP performs the query. The collapsed view attributes discovery to the consumer but does not mean consumer-direct routing was run. The first segment of the service arrow also does not prove that the producer received the request.</p>
    </section>}
    {httpInfo?.kind === 'unknown' && <p className="mb-3 text-xs leading-relaxed text-slate-500">This capture has no clear HTTP request or response headers, so the message type cannot be determined. It was not inferred from the message name or network-function direction.</p>}
        {highlights.length > 0 && <section aria-label="Key details" className="capture-highlights mb-3 border-b border-slate-200 pb-3">
          <h3 className="mb-2 text-xs font-semibold text-slate-700">Key details <span className="ml-2 font-normal text-slate-500">{isLog ? 'From this log' : 'From this capture'}</span></h3>
          <dl className="capture-highlights-list text-[13px] leading-5">
            {highlights.map(item => <div key={item.label}><dt className="text-slate-500">{item.label}</dt><dd className="min-w-0 text-slate-800">{item.value}</dd></div>)}
          </dl>
        </section>}
          </div>
        </details>}

    </div>
  </div>;
}

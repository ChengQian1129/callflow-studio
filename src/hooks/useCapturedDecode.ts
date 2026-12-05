import { useEffect, useMemo, useState } from 'react';
import type { IENode, MessageStep } from '../types/ie';
import { capturedAssetFetch } from '../utils/captureImport';

export function useCapturedDecode(capture: MessageStep['capture'], token: string | null) {
  const [decodedState, setDecoded] = useState<{ scope: string | null; parts: Record<string, IENode[]> }>({ scope: token, parts: {} });
  const decoded = useMemo(() => decodedState.scope === token ? decodedState.parts : {}, [decodedState, token]);
  const detailUrl = capture?.detailUrl;
  const relayDetailKey = JSON.stringify(capture?.scpRelay?.hops.map(hop => ({
    url: hop.detailUrl, source: hop.source, target: hop.target,
  })) ?? []);
  const hops = useMemo(() => JSON.parse(relayDetailKey) as Array<{ url?: string; source: string; target: string }>, [relayDetailKey]);
  const carrierUrls = useMemo(() => hops.length && hops.every(hop => hop.url)
    ? hops.map(hop => hop.url!) : detailUrl ? [detailUrl] : [], [hops, detailUrl]);
  const layers = capture?.detailLayers;
  const detailUrls = useMemo(() => [...carrierUrls, ...(layers?.map(layer => layer.url) ?? [])], [carrierUrls, layers]);
  const [decodeAttempt, setDecodeAttempt] = useState(0);
  const request = useMemo(() => ({ detailUrls, token, decodeAttempt }), [detailUrls, token, decodeAttempt]);
  const [failedRequest, setFailedRequest] = useState<typeof request>();
  const [visibleRequest, setVisibleRequest] = useState<typeof request>();
  const decodePending = Boolean(detailUrl && request.detailUrls.some(url => !decoded[url]));
  const decodeError = failedRequest === request;
  useEffect(() => {
    if (!decodePending || decodeError) return;
    const timer = window.setTimeout(() => setVisibleRequest(request), 200);
    return () => window.clearTimeout(timer);
  }, [decodePending, decodeError, request]);
  useEffect(() => {
    if (!decodePending) return;
    const controller = new AbortController();
    const missing = request.detailUrls.filter(url => !decoded[url]);
    void Promise.all(missing.map(async url => {
      const response = await capturedAssetFetch(url, request.token, controller.signal);
      if (!response.ok) throw new Error('Decode unavailable');
      const detail = await response.json() as { fields: IENode[] };
      if (!Array.isArray(detail.fields)) throw new Error('Invalid decoded fields');
      return [url, detail.fields] as const;
    })).then(parts => {
      if (!controller.signal.aborted) setDecoded(previous => ({ scope: request.token, parts: Object.fromEntries(
        Object.entries({ ...(previous.scope === request.token ? previous.parts : {}), ...Object.fromEntries(parts) }).slice(-8),
      ) }));
    }).catch(() => { if (!controller.signal.aborted) setFailedRequest(request); });
    return () => controller.abort();
  }, [decodePending, request, decoded]);
  return { carrierUrls, detailUrls, hops, decoded, decodePending, decodeError, showLoading: visibleRequest === request,
    retryDecode: () => setDecodeAttempt(attempt => attempt + 1) };
}

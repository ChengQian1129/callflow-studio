import type { MessageStep, TestStep } from '../types/ie';
import { httpMessageInfo } from './httpMessage';

export interface DelegatedDiscoveryTransaction {
  consumer_request_id: string; discovery_request_id: string; discovery_response_id: string; forwarded_request_id?: string;
  business_request_id?: string; business_frames?: number[];
  requester: string; target_nf: string; service: string; selected_endpoint: string;
  discovery_frames: number[]; response_frames: number[]; forwarded_frames?: number[];
}

/** Attach an existing same-run audit to its messages; never infer a requester from a lane or URI alone. */
export function explainDelegatedDiscovery(steps: TestStep[], transactions: DelegatedDiscoveryTransaction[]): TestStep[] {
  const annotations = new Map<string, NonNullable<MessageStep['capture']>['delegatedDiscovery']>();
  const matches = (id: string) => steps.filter((s): s is MessageStep => s.type === 'message' && Boolean(s.capture?.messageIds.includes(id)));
  const exactFrames = (a: number[], b: number[]) => JSON.stringify(a) === JSON.stringify(b);
  const uses = new Map<string, number>();
  for (const t of transactions) for (const id of [t.discovery_request_id, t.discovery_response_id]) uses.set(id, (uses.get(id) || 0) + 1);
  for (const t of transactions) {
    // Direct recordings have no SCP forwarding leg to project.
    if (!t.forwarded_request_id || !t.forwarded_frames) continue;
    if (uses.get(t.discovery_request_id) !== 1 || uses.get(t.discovery_response_id) !== 1) continue;
    const groups = [t.consumer_request_id, t.discovery_request_id, t.discovery_response_id, t.forwarded_request_id].map(matches);
    if (groups.some(g => g.length !== 1)) continue;
    const [consumer, query, response, forwarded] = groups.map(g => g[0]);
    const c = consumer.capture!; const q = query.capture!; const r = response.capture!; const f = forwarded.capture!;
    if (!c.pcapSha256 || [q, r, f].some(x => x.captureId !== c.captureId || x.pcapSha256 !== c.pcapSha256)) continue;
    if (consumer.source !== t.requester || consumer.target !== 'SCP' || query.source !== 'SCP' || query.target !== 'NRF'
      || response.source !== 'NRF' || response.target !== 'SCP' || forwarded.source !== 'SCP' || forwarded.target !== t.target_nf) continue;
    const qi = httpMessageInfo(query); const ri = httpMessageInfo(response);
    if (qi?.kind !== 'request' || qi.method !== 'GET' || !qi.path?.startsWith('/nnrf-disc/') || ri?.kind !== 'response' || ri.status !== '200') continue;
    const search = new URLSearchParams(qi.path.split('?')[1]);
    if (search.get('requester-nf-type') !== t.requester || search.get('target-nf-type') !== t.target_nf
      || !search.get('service-names')?.split(',').includes(t.service)) continue;
    if (!exactFrames(q.frames, t.discovery_frames) || !exactFrames(r.frames, t.response_frames) || !exactFrames(f.frames, t.forwarded_frames)) continue;
    if (![c, q, r, f].every(x => x.frames.length) || !(Math.max(...c.frames) < Math.min(...q.frames)
      && Math.max(...q.frames) < Math.min(...r.frames) && Math.max(...r.frames) < Math.min(...f.frames))) continue;
    if (`${f.dstIp}:${f.dstPort}` !== t.selected_endpoint) continue;
    const context = { requester: t.requester, targetNf: t.target_nf, service: t.service, selectedEndpoint: t.selected_endpoint,
      consumerFrames: c.frames, queryFrames: q.frames, responseFrames: r.frames, forwardedFrames: f.frames };
    annotations.set(query.id, context); annotations.set(response.id, context);
  }
  return steps.map(step => step.type === 'message' && step.capture && annotations.has(step.id)
    ? { ...step, capture: { ...step.capture, delegatedDiscovery: annotations.get(step.id) } } : step);
}

/** Consumer-level presentation only; capture bytes, endpoints and timestamps remain unchanged. */
export function collapseDelegatedDiscovery(steps: TestStep[]): TestStep[] {
  return steps.map(step => {
    if (step.type !== 'message' || !step.capture?.delegatedDiscovery || step.capture.discoveryProjection) return step;
    const requester = step.capture.delegatedDiscovery.requester;
    const query = step.source === 'SCP' && step.target === 'NRF';
    const response = step.source === 'NRF' && step.target === 'SCP';
    if (!query && !response) return step;
    const source = query ? requester : 'NRF';
    const target = query ? 'NRF' : requester;
    return { ...step, source, target, from_role: source, to_role: target,
      capture: { ...step.capture, discoveryProjection: { source: step.source, target: step.target } } };
  });
}

import type { IENode, MessageStep, TestStep } from '../types/ie';
import { httpMessageInfo } from './httpMessage';

const leaves = (nodes: IENode[]): IENode[] => nodes.flatMap(node => node.type === 'container' ? leaves(node.children) : [node]);
const relayHeaders = (step: MessageStep) => {
  const values = new Map<string, Set<string>>();
  let name = '';
  for (const node of leaves(step.capture?.fields ?? [])) {
    if (node.type !== 'leaf') continue;
    if (node.description?.startsWith('Wireshark: http2.header.name;')) name = String(node.value).toLowerCase();
    else if (node.description?.startsWith('Wireshark: http2.header.value;')) {
      const entries = values.get(name) ?? new Set<string>();
      entries.add(String(node.value)); values.set(name, entries); name = '';
    }
  }
  return (['senderTimestamp', 'userAgent', 'targetApiRoot'] as const).map((key, index) => {
    const entries = values.get(['3gpp-sbi-sender-timestamp', 'user-agent', '3gpp-sbi-target-apiroot'][index]);
    return entries?.size === 1 ? [...entries][0] : entries?.size ? undefined
      : step.capture?.relayEvidence?.[key];
  });
};

/** Separate recorded SCP service traffic from relay observations lacking proof. */
export function scpPresentationCounts(steps: TestStep[]) {
  const messages = steps.filter((step): step is MessageStep => step.type === 'message');
  const remaining = messages.filter(step => step.source === 'SCP' || step.target === 'SCP');
  const independent = (step: MessageStep) => {
    if (![step.source, step.target].includes('NRF')) return false;
    const http = httpMessageInfo(step);
    if (!/^\/nnrf-(?:nfm|disc)\//.test(http?.path ?? '')) return false;
    let request = step;
    if (http?.kind === 'response') {
      const requestId = value(step, 'http.request_id');
      const candidates = messages.filter(candidate => candidate.capture?.captureId === step.capture?.captureId
        && candidate.capture?.messageIds.includes(requestId ?? ''));
      if (candidates.length !== 1) return false;
      request = candidates[0];
    } else if (http?.kind !== 'request') return false;
    const [, agent, target] = relayHeaders(request);
    return (request.source === 'SCP' && agent === 'SCP')
      || (request.source === 'SCP' && request.target === 'NRF'
        && httpMessageInfo(request)?.method === 'GET'
        && httpMessageInfo(request)?.path?.startsWith('/nnrf-disc/'))
      || (request.source === 'NRF' && request.target === 'SCP' && !target
        && httpMessageInfo(request)?.path === '/nnrf-nfm/v1/nf-status-notify');
  };
  return { retainedScpCount: remaining.length, unresolvedScpCount: remaining.filter(step => !independent(step)).length };
}
const value = (step: MessageStep, id: string) => {
  // Shared projections rebind decoder links while retaining original fields.
  if (step.capture?.messageIds.some(messageId => /^message-\d{4}$/.test(messageId))) {
    if (id === 'http.request_id') return step.capture.relayEvidence?.requestId;
    if (id === 'http.response_id') return step.capture.relayEvidence?.responseId;
  }
  const values = new Set(step.capture?.fields.filter(node => node.type === 'leaf' && node.id === id)
    .map(node => node.type === 'leaf' ? String(node.value) : ''));
  return values.size === 1 ? [...values][0] : values.size ? undefined
    : id === 'http.request_id' ? step.capture?.relayEvidence?.requestId : step.capture?.relayEvidence?.responseId;
};
const pathKey = (path: string) => {
  const queryAt = path.indexOf('?');
  if (queryAt < 0) return path;
  const query = new URLSearchParams(path.slice(queryAt + 1));
  query.sort(); // SCP may reserialize named query parameters in a different order.
  return `${path.slice(0, queryAt)}?${query.toString()}`;
};
const body = (step: MessageStep): string | null => {
  if (step.capture?.relayEvidence?.bodySha256) return `sha256:${step.capture.relayEvidence.bodySha256}`;
  const fields = leaves(step.capture?.fields || []).filter(node => node.type === 'leaf');
  const data = fields.filter(node => node.description?.startsWith('Wireshark: http2.data.data;'));
  if (data.length) return data.map(node => String(node.value).replace(/[:\s]/g, '').toLowerCase()).join('');
  // Do not infer an empty body merely because the decoder did not export one.
  return fields.some(node => node.description?.startsWith('Wireshark: http2.flags.end_stream;')
    && /^(true|1)$/i.test(String(node.value))) ? '' : null;
};

const sameCapture = (first: MessageStep, second: MessageStep) => Boolean(first.capture?.pcapSha256)
  && first.capture?.captureId === second.capture?.captureId && first.capture?.pcapSha256 === second.capture?.pcapSha256;

export function capturedHttpResponseLookup(messages: readonly MessageStep[], info: ReadonlyMap<MessageStep, ReturnType<typeof httpMessageInfo>>) {
  const byMessageId = new Map<string, MessageStep[]>();
  for (const step of messages) for (const id of step.capture?.messageIds ?? []) {
    const matches = byMessageId.get(id) ?? [];
    matches.push(step);
    byMessageId.set(id, matches);
  }
  const positions = new Map(messages.map((step, index) => [step.id, index]));
  return (request: MessageStep) => {
    const id = value(request, 'http.response_id');
    const candidates = id ? (byMessageId.get(id) ?? []).filter(response => sameCapture(request, response)) : [];
    if (candidates.length !== 1 || !request.capture) return undefined;
    const [response] = candidates;
    const sent = request.capture;
    const received = response.capture;
    return received && info.get(response)?.kind === 'response'
      && sent.messageIds.includes(value(response, 'http.request_id') ?? '')
      && request.source === response.target && request.target === response.source
      && sent.srcIp === received.dstIp && sent.dstIp === received.srcIp
      && sent.srcPort === received.dstPort && sent.dstPort === received.srcPort
      && (positions.get(request.id) ?? Infinity) < (positions.get(response.id) ?? -1) ? response : undefined;
  };
}

/** A logical presentation of uniquely correlated, complete proxy transactions.
 * Never changes the capture or infers a different executed topology.
 */
export function collapseScpRelays(steps: TestStep[]): TestStep[] {
  const messages = steps.filter((step): step is MessageStep => step.type === 'message' && Boolean(step.capture));
  const info = new Map(messages.map(step => [step, httpMessageInfo(step)]));
  const bodies = new Map(messages.map(step => [step, body(step)]));
  const headers = new Map(messages.map(step => [step, relayHeaders(step)]));
  const positions = new Map(steps.map((step, index) => [step.id, index]));
  const response = capturedHttpResponseLookup(messages, info);
  const incoming = messages.filter(step => step.target === 'SCP' && step.source !== 'SCP' && info.get(step)?.kind === 'request');
  const outgoing = messages.filter(step => step.source === 'SCP' && step.target !== 'SCP' && info.get(step)?.kind === 'request');
  const pairs: Array<{ q: MessageStep; f: MessageStep; r: MessageStep; back: MessageStep }> = [];
  for (const q of incoming) {
    const back = response(q); const qi = info.get(q)!;
    if (!back || !qi.method || !qi.path || bodies.get(q) == null) continue;
    for (const f of outgoing) {
      const fi = info.get(f)!; const r = response(f);
      if (!r || !sameCapture(q, f) || qi.method !== fi.method || !fi.path || pathKey(qi.path) !== pathKey(fi.path)) continue;
      if (headers.get(q)!.slice(0, 2).some((entry, index) => entry !== undefined && headers.get(f)![index] !== undefined
        && entry !== headers.get(f)![index])) continue;
      const targetApiRoot = headers.get(q)![2];
      if (targetApiRoot) {
        try {
          const endpoint = new URL(targetApiRoot);
          if (endpoint.hostname !== f.capture!.dstIp || (endpoint.port || (endpoint.protocol === 'https:' ? '443' : '80')) !== f.capture!.dstPort) continue;
        } catch { continue; }
      }
      if (!(positions.get(q.id)! < positions.get(f.id)! && positions.get(r.id)! < positions.get(back.id)!)) continue;
      if (bodies.get(q) !== bodies.get(f) || bodies.get(r) == null || bodies.get(r) !== bodies.get(back)) continue;
      if (!info.get(r)?.status || info.get(r)?.status !== info.get(back)?.status) continue;
      pairs.push({ q, f, r, back });
    }
  }
  // Reject ambiguous concurrent/retried matches in both directions, rather than
  // picking the closest message with the same URI.
  const replacements = new Map<string, MessageStep>();
  const removed = new Set<string>();
  const merge = (first: MessageStep, second: MessageStep, source: string, target: string): MessageStep => {
    const a = first.capture!; const b = second.capture!;
    const hops = [first, second].map(step => ({ source: step.source, target: step.target,
      messageIds: step.capture!.messageIds, frames: step.capture!.frames, relativeTime: step.capture!.relativeTime,
      transport: step.capture!.transport, srcIp: step.capture!.srcIp, dstIp: step.capture!.dstIp,
      srcPort: step.capture!.srcPort, dstPort: step.capture!.dstPort, detailUrl: step.capture!.detailUrl }));
    const fields: IENode[] = [...a.fields, ...(b.fields.length ? [{ id: `scp-hop-${second.id}`, label: `SCP relay segment · ${second.source} → ${second.target}`,
      type: 'container' as const, isExpanded: false, children: b.fields }] : [])];
    return { ...first, id: `scp-relay-${first.id}-${second.id}`, source, target, from_role: source, to_role: target,
      summary: [...new Set([first.summary, second.summary].filter(Boolean))].join('\n'),
      description: `SCP relay folded: ${source} → SCP → ${target}. The arrow represents one business exchange; both original transport legs remain in the capture evidence.`,
      optionalIEs: fields,
      capture: { ...a, fields, via: 'SCP (relay folded)', scpRelay: { hops },
        encapsulation: a.encapsulation?.replace('\u7bad\u5934\u7aef\u70b9\u4e3a\u5b9e\u9645\u627f\u8f7d\u94fe\u8def\u3002', 'Arrow endpoints indicate the actual carrier.')
          .replace('Arrow endpoints indicate the actual carrier.', 'Carrier details refer to the original relay legs; the current arrow shows the folded business exchange.'),
        messageIds: [...new Set([...a.messageIds, ...b.messageIds])],
        frames: [...new Set([...a.frames, ...b.frames])].sort((x, y) => x - y),
        warnings: [...new Set([...a.warnings, ...b.warnings])] } };
  };
  for (const pair of pairs) {
    if (pairs.filter(p => p.q === pair.q || p.f === pair.f).length !== 1) continue;
    replacements.set(pair.q.id, merge(pair.q, pair.f, pair.q.source, pair.f.target));
    replacements.set(pair.r.id, merge(pair.r, pair.back, pair.r.source, pair.back.target));
    removed.add(pair.f.id); removed.add(pair.back.id);
    // NAS decoded from the same two proven-equal HTTP bodies must follow their
    // parent relay too. Match only unique embedded observations on those frames.
    for (const [first, second] of [[pair.q, pair.f], [pair.r, pair.back]]) {
      const embedded = (parent: MessageStep) => messages.filter(step =>
        /^SBI embedded (?:NAS|N2 SM transfer)$/.test(step.capture?.encapsulation ?? '')
        && sameCapture(parent, step) && step.source === parent.source && step.target === parent.target
        && step.capture!.frames.every(frame => parent.capture!.frames.includes(frame)));
      const left = embedded(first), right = embedded(second);
      for (const child of left) {
        const matches = (step: MessageStep) => step.protocol === child.protocol && step.messageName === child.messageName;
        const peers = right.filter(matches);
        if (peers.length !== 1 || left.filter(matches).length !== 1) continue;
        replacements.set(child.id, merge(child, peers[0], first.source, second.target));
        removed.add(peers[0].id);
      }
    }
  }
  // SCP-originated discovery, failures and incomplete/ambiguous exchanges stay
  // visible with their actual endpoints; no evidence disappears on folding.
  return steps.filter(step => !removed.has(step.id)).map(step => replacements.get(step.id) || step);
}

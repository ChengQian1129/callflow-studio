import type { IENode, MessageStep, TestStep } from '../types/ie';
import { httpMessageInfo } from './httpMessage';
import { parseNodeLabel } from './nodeLayout';
import { capturedHttpResponseLookup } from './scpRelay';

function decodedNumber(nodes: readonly IENode[], name: string) {
  const values = new Set<string>();
  const visit = (entries: readonly IENode[]) => {
    for (const entry of entries) {
      if (entry.type === 'container') visit(entry.children);
      else if (entry.description?.startsWith(`Decoded field: ${name};`)) {
        const value = String(entry.value);
        // Connection-level HTTP/2 control frames can share the request packet.
        if (name !== 'http2.streamid' || value !== '0') values.add(value);
      }
    }
  };
  visit(nodes);
  const [value] = values;
  return values.size === 1 && /^\d+$/.test(value) ? value : undefined;
}

function matchesDecodedDiscovery(request: MessageStep, response: MessageStep) {
  const sent = request.capture, received = response.capture;
  if (!sent || !received || !sent.pcapSha256 || !sent.captureId || sent.captureId !== received.captureId
    || sent.pcapSha256 !== received.pcapSha256 || request.source !== response.target || request.target !== response.source
    || !sent.srcIp || !sent.dstIp || !sent.srcPort || !sent.dstPort || sent.srcIp !== received.dstIp || sent.dstIp !== received.srcIp
    || sent.srcPort !== received.dstPort || sent.dstPort !== received.srcPort) return false;
  const requestIn = decodedNumber(received.fields, 'http2.request_in');
  return !!requestIn && sent.frames.includes(Number(requestIn)) && ['tcp.stream', 'http2.streamid'].every(field => {
    const value = decodedNumber(sent.fields, field);
    return !!value && value === decodedNumber(received.fields, field);
  });
}

function hasNormalizedLink(step: MessageStep, id: 'request_id' | 'response_id') {
  return !!(step.capture?.fields.some(field => field.id === `http.${id}`)
    || step.capture?.relayEvidence?.[id === 'request_id' ? 'requestId' : 'responseId']);
}

export function previewDiscoveryPairs(steps: readonly TestStep[]) {
  const messages = steps.filter((step): step is MessageStep => step.type === 'message' && !!step.capture);
  const info = new Map(messages.map(step => [step, httpMessageInfo(step)]));
  const lookup = capturedHttpResponseLookup(messages, info);
  const pairs = new Map<string, { responseId: string; status: string; targetNf: string; service: string }>();
  steps.forEach((step, index) => {
    if (step.type !== 'message' || !step.capture || parseNodeLabel(step.target).baseRole !== 'NRF') return;
    const request = info.get(step);
    if (request?.kind !== 'request' || request.method !== 'GET' || !request.path) return;
    const [resource, query] = request.path.split('?');
    if (!/^\/nnrf-disc\/v\d+\/nf-instances$/.test(resource)) return;
    const linked = lookup(step);
    const nativeResponses = !linked && !hasNormalizedLink(step, 'response_id')
      ? messages.filter(candidate => info.get(candidate)?.kind === 'response' && matchesDecodedDiscovery(step, candidate)) : [];
    const native = nativeResponses.length === 1 ? nativeResponses[0] : undefined;
    if (native && messages.some(candidate => candidate !== step && info.get(candidate)?.kind === 'request'
        && matchesDecodedDiscovery(candidate, native))) return;
    const response = linked ?? (native && !hasNormalizedLink(native, 'request_id') && /^2\d{2}$/.test(info.get(native)?.status ?? '') ? native : undefined);
    const status = response && info.get(response)?.status;
    if (!response || response !== steps[index + 1] || !status || !response.capture?.frames.length
        || !step.capture.frames.length || Math.max(...step.capture.frames) >= Math.min(...response.capture.frames)) return;
    const params = new URLSearchParams(query);
    pairs.set(step.id, { responseId: response.id, status, targetNf: params.get('target-nf-type') ?? '',
      service: params.get('service-names') ?? '' });
  });
  return pairs;
}

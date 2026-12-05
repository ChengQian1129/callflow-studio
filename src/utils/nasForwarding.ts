import type { MessageStep, TestStep } from '../types/ie';

export interface NasForwardingPath {
  messageName: string;
  kind: 'rrc-ngap' | 's1ap-nas-eps';
  nodes: string[];
  hops: MessageStep[];
}

export interface NgapNasPresentation {
  carrierName: string;
  nasMessageName: string;
}

/** Parse a known NGAP/S1AP carrier's decoder NAS label without changing raw evidence. */
export function parseNgapNasPresentation(protocol: string, messageName: string): NgapNasPresentation | undefined {
  if (protocol !== 'NGAP' && protocol !== 'S1AP') return undefined;
  const separator = messageName.indexOf('/');
  if (separator <= 0 || separator === messageName.length - 1) return undefined;
  const carrierName = messageName.slice(0, separator)
    .replace(/_/g, ' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/\s+/g, ' ')
    .trim();
  // Slash notation alone is not proof of NAS encapsulation. Only carriers that
  // can carry NAS accept this decoder convention; unfamiliar labels stay intact.
  const nasCarrier = protocol === 'S1AP'
    ? /^(InitialUEMessage|UplinkNASTransport|DownlinkNASTransport|InitialContextSetupRequest)$/i
    : /^(InitialUEMessage|UplinkNASTransport|DownlinkNASTransport|InitialContextSetupRequest|PDUSessionResource(?:SetupRequest|ModifyRequest|ReleaseCommand))$/i;
  if (!nasCarrier.test(carrierName.replace(/\s+/g, ''))) return undefined;
  const nasMessageName = messageName.slice(separator + 1)
    .replace(/_/g, ' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/\s+/g, ' ')
    .trim();
  return carrierName && nasMessageName ? { carrierName, nasMessageName } : undefined;
}

function hasCaptureIdentity(step: MessageStep): boolean {
  const capture = step.capture;
  return !!capture?.pcapSha256 && capture.messageIds.some(id =>
    step.id === `${capture.captureId}-${id}` || step.id === id
    // Immutable shared Cases use step-N externally and mN within capture.
    || /^m[1-9]\d*$/.test(id) && step.id === `${capture.captureId}-step-${id.slice(1)}`
    || /^recording-\d{2}$/.test(capture.captureId) && /^message-\d{4}$/.test(id)
      && step.id.endsWith(`-step-${id.slice('message-'.length)}`));
}

function ranIdentity(label: string): { family: string; instance?: string } | undefined {
  const match = /^(gNB|gNodeB)(?:#([1-9]\d*))?$/i.exec(label);
  return match ? { family: 'gnb', instance: match[2] } : undefined;
}

function compatibleRanLabels(left: string, right: string): boolean {
  if (left === right) return true;
  const a = ranIdentity(left);
  const b = ranIdentity(right);
  return !!a && !!b && a.family === b.family
    && (!a.instance || !b.instance || a.instance === b.instance);
}

function resolvedRanLabel(left: string, right: string): string {
  const a = ranIdentity(left);
  const b = ranIdentity(right);
  if (a && b && !a.instance && b.instance) return right;
  return left;
}

function frameBounds(step: MessageStep): [number, number] | undefined {
  const frames = step.capture?.frames;
  if (!frames?.length || frames.some(frame => !Number.isInteger(frame) || frame <= 0)) return undefined;
  return [Math.min(...frames), Math.max(...frames)];
}

/** Link recorded carriers only through the explicit evidence reference, never name or proximity. */
export function indexNasForwarding(steps: TestStep[]): Map<string, NasForwardingPath> {
  const messages = steps.filter((step): step is MessageStep => step.type === 'message');
  const byId = new Map<string, MessageStep[]>();
  for (const step of messages) byId.set(step.id, [...(byId.get(step.id) ?? []), step]);
  const rrcByPdu = new Map<string, MessageStep[]>();
  const ngapByPdu = new Map<string, MessageStep[]>();
  for (const step of messages) {
    const digest = step.protocol === 'RRC'
      ? step.capture?.radioNas?.pduSha256
      : step.protocol === 'NGAP'
        ? step.capture?.embeddedNas?.pduSha256
        : undefined;
    if (!digest || !/^[a-f0-9]{64}$/i.test(digest) || !step.capture?.pcapSha256) continue;
    const key = `${step.capture.captureId}:${step.capture.pcapSha256}:${digest.toLowerCase()}`;
    const groups = step.protocol === 'RRC' ? rrcByPdu : ngapByPdu;
    groups.set(key, [...(groups.get(key) ?? []), step]);
  }
  const candidates = new Map<string, NasForwardingPath[]>();
  const radioCandidateCounts = new Map<string, number>();
  for (const radio of messages) {
    const payload = radio.capture?.radioNas;
    if (radio.protocol !== 'RRC' || !payload || payload.decodeStatus === 'undecoded'
      || byId.get(radio.id)?.length !== 1 || !radio.capture?.pcapSha256) continue;
    let ngap: MessageStep | undefined;
    if (payload.ngapStepId) {
      const matches = byId.get(payload.ngapStepId);
      if (matches?.length !== 1) continue;
      ngap = matches[0];
    } else {
      const key = `${radio.capture.captureId}:${radio.capture.pcapSha256}:${payload.pduSha256.toLowerCase()}`;
      const radioMatches = rrcByPdu.get(key);
      const coreMatches = ngapByPdu.get(key);
      if (coreMatches?.length !== 1 || radioMatches?.length !== 1) continue;
      ngap = coreMatches[0];
    }
    if (!ngap) continue;
    const nas = ngap.capture?.embeddedNas;
    const radioUe = radio.capture?.accessContext;
    const coreUe = ngap.capture?.accessContext;
    const hashKey = radio.capture?.pcapSha256
      ? `${radio.capture.captureId}:${radio.capture.pcapSha256}:${payload.pduSha256.toLowerCase()}`
      : '';
    const uniqueUnreferencedPair = !payload.ngapStepId && !!hashKey
      && rrcByPdu.get(hashKey)?.length === 1 && ngapByPdu.get(hashKey)?.length === 1
      && nas?.correlationBasis === 'unique_same_capture_pdu_hash';
    const exactCaptureHash = payload.correlationBasis === 'unique_same_capture_pdu_hash'
      && nas?.correlationBasis === 'unique_same_capture_pdu_hash'
      && radio.capture?.captureId === ngap.capture?.captureId
      && radio.capture?.pcapSha256 === ngap.capture?.pcapSha256;
    const legacyContext = !!radio.procedureInstanceId && radio.procedureInstanceId === ngap.procedureInstanceId
      && !!radioUe?.ue && !!radioUe.ranUeId && radioUe.ue === coreUe?.ue && radioUe.ranUeId === coreUe?.ranUeId;
    if (ngap.protocol !== 'NGAP' || !nas || !hasCaptureIdentity(radio) || !hasCaptureIdentity(ngap)
      || (!legacyContext && !exactCaptureHash && !uniqueUnreferencedPair)
      || !/^[a-f0-9]{64}$/i.test(payload.pduSha256) || payload.pduSha256 !== nas.pduSha256
      || radio.direction !== ngap.direction) continue;
    const ue = radioUe?.ue || (nas.source === 'UE' ? nas.source : nas.target === 'UE' ? nas.target : undefined);
    if (!ue) continue;
    const source = nas.source === 'UE' ? ue : nas.source;
    const target = nas.target === 'UE' ? ue : nas.target;
    const uplink = radio.direction === 'uplink';
    const first = uplink ? radio : ngap;
    const second = uplink ? ngap : radio;
    const ranLeft = uplink ? first.target : second.source;
    const ranRight = uplink ? second.source : first.target;
    const radioBounds = frameBounds(radio);
    const ngapBounds = frameBounds(ngap);
    const framesInOrder = legacyContext || (!!radioBounds && !!ngapBounds
      && (uplink ? radioBounds[1] < ngapBounds[0] : ngapBounds[1] < radioBounds[0]));
    const contextCompatible = (!radioUe?.ue || !coreUe?.ue || radioUe.ue === coreUe.ue)
      && (!radioUe?.ranUeId || !coreUe?.ranUeId || radioUe.ranUeId === coreUe.ranUeId);
    if (first.source !== source || !compatibleRanLabels(ranLeft, ranRight) || second.target !== target
      || !framesInOrder || !contextCompatible
      || (uplink ? radio.source : radio.target) !== ue) continue;
    // The core decoder may label the outer UL/DL NAS transport while RRC resolves its inner 5GSM message.
    const path: NasForwardingPath = {
      kind: 'rrc-ngap', messageName: payload.messageName,
      nodes: [source, resolvedRanLabel(ranLeft, ranRight), target], hops: [first, second],
    };
    candidates.set(ngap.id, [...(candidates.get(ngap.id) ?? []), path]);
    radioCandidateCounts.set(radio.id, (radioCandidateCounts.get(radio.id) ?? 0) + 1);
  }
  const result = new Map<string, NasForwardingPath>();
  // Multiple radio transmissions referencing one core packet are ambiguous, not two proven paths.
  for (const paths of candidates.values()) if (paths.length === 1) {
    const [radio, ngap] = paths[0].hops[0].protocol === 'RRC'
      ? [paths[0].hops[0], paths[0].hops[1]]
      : [paths[0].hops[1], paths[0].hops[0]];
    if (radioCandidateCounts.get(radio.id) !== 1 || byId.get(ngap.id)?.length !== 1) continue;
    for (const hop of paths[0].hops) result.set(hop.id, paths[0]);
  }

  const epsCandidates = new Map<string, NasForwardingPath[]>();
  for (const nasStep of messages) {
    const occurrence = nasStep.capture?.decoderOccurrence;
    const carrierMatches = occurrence?.carrierId
      ? messages.filter(step => step.protocol === 'S1AP' && step.capture?.decoderOccurrence?.id === occurrence.carrierId)
      : [];
    if (nasStep.protocol !== 'NAS-EPS' || carrierMatches.length !== 1 || !hasCaptureIdentity(nasStep)
      || byId.get(nasStep.id)?.length !== 1) continue;
    const carrier = carrierMatches[0];
    const carrierOccurrence = carrier.capture?.decoderOccurrence;
    if (!carrierOccurrence || !hasCaptureIdentity(carrier) || byId.get(carrier.id)?.length !== 1
      || carrier.capture?.captureId !== nasStep.capture?.captureId
      || carrier.capture?.pcapSha256 !== nasStep.capture?.pcapSha256
      || JSON.stringify(carrier.capture?.frames) !== JSON.stringify(nasStep.capture?.frames)
      || !carrier.capture?.frames.length || !nasStep.capture?.frames.includes(carrier.capture.frames[0])
      || carrier.source !== nasStep.source && nasStep.source !== 'UE'
      || carrier.target !== nasStep.target && nasStep.target !== 'UE'
      || !/^(?:eNB|eNodeB)$/i.test(carrier.source) && !/^(?:eNB|eNodeB)$/i.test(carrier.target)
      || (nasStep.direction !== 'uplink' && nasStep.direction !== 'downlink')
      || carrier.direction !== nasStep.direction) continue;
    const uplink = nasStep.direction === 'uplink';
    const core = uplink ? carrier.target : carrier.source;
    const ran = uplink ? carrier.source : carrier.target;
    const first = uplink ? nasStep : carrier;
    const second = uplink ? carrier : nasStep;
    const path: NasForwardingPath = {
      kind: 's1ap-nas-eps', messageName: nasStep.messageName,
      nodes: uplink ? ['UE', ran, core] : [core, ran, 'UE'], hops: [first, second],
    };
    epsCandidates.set(carrier.id, [...(epsCandidates.get(carrier.id) ?? []), path]);
  }
  for (const paths of epsCandidates.values()) if (paths.length === 1) {
    for (const hop of paths[0].hops) result.set(hop.id, paths[0]);
  }

  return result;
}

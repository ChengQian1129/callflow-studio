import type { IENode, MessageStep, TestStep } from '../types/ie';
import { capturedDecoderSubtreeAlias } from './capturedIeTruth';
import { decodedNasMessageName } from './nasDecode';

/** Fold decoded layers only when one unique physical carrier contains their exact capture frames. */
export function foldCapturedLayers(steps: TestStep[]): TestStep[] {
  const isPhysicalCapture = (capture?: MessageStep['capture']): capture is NonNullable<MessageStep['capture']> => !!capture
    && (capture.evidenceKind === 'pcap_frame' || (!!capture.pcapSha256 && capture.frames.length > 0));
  const messages = steps.filter((step): step is MessageStep => step.type === 'message');
  const children = new Map<string, MessageStep[]>();
  const folded = new Set<string>();
  for (const child of messages) {
    const nasLayer = child.protocol === 'NAS-5GS' || child.protocol === 'NAS-EPS';
    const n2Transfer = child.protocol === 'NGAP' && child.messageName.endsWith('Transfer');
    if (!nasLayer && !n2Transfer) continue;
    const c = child.capture;
    if (!isPhysicalCapture(c) || !c.frames.length) continue;
    const parents = messages.filter(parent => {
      const p = parent.capture;
      if (!p || parent.id === child.id || !isPhysicalCapture(p)) return false;
      if (![p.captureId, p.pcapSha256, p.transport, p.srcIp, p.dstIp, p.srcPort, p.dstPort].every(Boolean)) return false;
      const eligibleCarrier = parent.protocol === 'HTTP/SBI'
        || (nasLayer && ['NGAP', 'S1AP', 'RRC'].includes(parent.protocol))
        || (n2Transfer && parent.protocol === 'NAS-5GS' && c.transport === 'TCP');
      if (!eligibleCarrier) return false;
      // An N2 SM Transfer decoded inside an SBI body is itself a payload,
      // not a second physical carrier competing with its enclosing HTTP.
      if (parent.protocol === 'NGAP' && parent.messageName.endsWith('Transfer')) return false;
      if (n2Transfer && parent.protocol === 'NAS-5GS'
        && (parent.source !== child.source || parent.target !== child.target)) return false;
      // Multiple SCTP PDUs can share every frame and endpoint. Byte-bound
      // decoder occurrence identity resolves the physical payload owner.
      if (c.decoderOccurrence?.carrierId && p.decoderOccurrence?.id !== c.decoderOccurrence.carrierId) return false;
      return p.captureId === c.captureId && p.pcapSha256 === c.pcapSha256
        && p.transport === c.transport && p.srcIp === c.srcIp && p.dstIp === c.dstIp
        && p.srcPort === c.srcPort && p.dstPort === c.dstPort
        && c.frames.every(frame => p.frames.includes(frame));
    });
    const httpParents = n2Transfer ? parents.filter(parent => parent.protocol === 'HTTP/SBI') : [];
    const candidates = httpParents.length ? httpParents : parents;
    if (candidates.length !== 1) continue;
    const parent = candidates[0];
    children.set(parent.id, [...children.get(parent.id) || [], child]);
    folded.add(child.id);
  }
  return steps.filter(step => !folded.has(step.id)).map(step => {
    const layers = children.get(step.id);
    if (step.type !== 'message' || !step.capture || !layers?.length) return step;
    const nasLayers = layers.filter(layer => layer.protocol === 'NAS-5GS' || layer.protocol === 'NAS-EPS');
    const payloads = nasLayers.filter(layer => !['UL NAS transport', 'DL NAS transport'].includes(layer.messageName));
    const payload = payloads.length === 1 ? payloads[0] : nasLayers.length === 1 ? nasLayers[0] : undefined;
    const decodedPayloadName = payload ? decodedNasMessageName(payload.capture?.fields || []) : undefined;
    const epsDecodedName = nasLayers.find(layer => layer.protocol === 'NAS-EPS');
    const epsPayloadName = epsDecodedName
      ? decodedNasMessageName(epsDecodedName.capture?.fields || []) || epsDecodedName.messageName
      : undefined;
    const epsLayers = nasLayers.filter(layer => layer.protocol === 'NAS-EPS');
    const epsLayer = epsLayers.length === 1 ? epsLayers[0] : undefined;
    const epsOccurrence = epsLayer?.capture?.decoderOccurrence;
    const epsMessageId = epsLayer?.messageId || epsLayer?.capture?.messageIds[0];
    const carrierOccurrence = step.capture.decoderOccurrence;
    const foldedNas = step.protocol === 'S1AP' && epsLayer && epsMessageId && epsOccurrence?.id && epsOccurrence.carrierId
      && carrierOccurrence?.id === epsOccurrence.carrierId
      && /^(?:eNB|eNodeB)$/i.test(step.source) !== /^(?:eNB|eNodeB)$/i.test(step.target)
      && epsLayer.direction === step.direction
      && (step.direction === 'uplink'
        && (epsLayer.source === step.source || epsLayer.source === 'UE') && epsLayer.target === step.target
        || step.direction === 'downlink'
          && epsLayer.source === step.source && (epsLayer.target === step.target || epsLayer.target === 'UE'))
      && epsLayer.capture?.frames.some(frame => step.capture!.frames.includes(frame))
      ? {
        messageId: epsMessageId,
        messageName: epsPayloadName || epsLayer.messageName,
        direction: step.direction as 'uplink' | 'downlink',
        decoderOccurrenceId: epsOccurrence.id,
        carrierOccurrenceId: carrierOccurrence.id,
        frame: epsLayer.capture.frames.find(frame => step.capture!.frames.includes(frame))!,
      }
      : undefined;
    const fields: IENode[] = [...step.capture.fields, ...layers.map(layer => ({
      id: `layer-${layer.id}`, type: 'container' as const, label: `${layer.protocol} · ${layer.messageName}`,
      isExpanded: true, children: layer.capture!.fields,
      // Only a byte-bound occurrence with an exact original subtree can alias
      // the carrier's decode. Independent/decrypted sibling payloads remain visible.
      readingAliasOf: layer.capture!.decoderOccurrence?.carrierId
        && layer.capture!.decoderOccurrence.carrierId === step.capture!.decoderOccurrence?.id
        && layer.capture!.fields.length === 1
        ? capturedDecoderSubtreeAlias(step.capture!.fields, layer.capture!.fields[0]) : undefined,
    }))];
    return {
      ...step,
      messageName: step.protocol === 'NGAP' && payloads.length === 1
        ? decodedPayloadName || payloads[0].messageName : step.messageName,
      truthContext: step.truthContext || {
        protocol: step.protocol,
        messageName: step.messageName,
        messageId: step.messageId,
        source: step.source,
        target: step.target,
        primary_ref: step.primary_ref,
      },
      summary: [...new Set([step.summary, ...layers.map(layer => layer.summary)].filter(Boolean))].join('\n'),
      optionalIEs: fields,
      capture: { ...step.capture, fields, ...(foldedNas ? { foldedNas } : {}),
        ...(step.capture.detailUrl ? { detailLayers: layers.flatMap(layer => layer.capture?.detailUrl ? [{
          id: `layer-${layer.id}`, label: `${layer.protocol} · ${layer.messageName}`, url: layer.capture.detailUrl,
          aliasesCarrier: Boolean(layer.capture.decoderOccurrence?.carrierId
            && layer.capture.decoderOccurrence.carrierId === step.capture?.decoderOccurrence?.id),
        }] : []) } : {}),
        decodedNas: payload ? { protocol: payload.protocol, messageName: decodedPayloadName || payload.messageName,
          decodeStatus: decodedPayloadName || !/undecoded/i.test(payload.messageName) ? 'decoded' : 'undecoded' } : step.capture.decodedNas,
        messageIds: [...new Set([...(step.capture.messageIds || []), ...layers.flatMap(layer => layer.capture!.messageIds)])],
        warnings: [...new Set([...step.capture.warnings, ...layers.flatMap(layer => layer.capture!.warnings)])],
        encapsulation: `Same-frame carrier: ${step.protocol} · ${step.messageName}\n${layers.map(layer => layer.messageName).join(' → ')}\nThese are decoded layers of one transmission, not additional messages. Arrow endpoints indicate the actual carrier.`,
      },
    };
  });
}

/** Shared projection boundary used by public and protected Case readers. */
export function preparePreviewSteps(steps: TestStep[], expandProtocolLayers = false): TestStep[] {
  return expandProtocolLayers ? steps : foldCapturedLayers(steps);
}


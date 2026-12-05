import type { MessageStep } from '../types/ie';
import { httpMessageInfo, type HttpMessageInfo } from './httpMessage';
import { parseNgapNasPresentation } from './nasForwarding';
import { decodedNasMessageName } from './nasDecode';

export interface MessagePresentation {
  rawName: string;
  diagramName: string;
  detailName: string;
  http: HttpMessageInfo | null;
  nas?: {
    messageName: string;
    carrierName: string;
    caption: string;
    basis: 'decoder_label' | 'decoded_payload' | 'undecoded_payload' | 'audited_nea0' | 'audited_authenticated_nas';
  };
}

// Protocol vocabulary, independent of the source case or decoder spelling.
const NGAP_CARRIERS = [
  'NGReset', 'NGResetAcknowledge',
  'RANConfigurationUpdate', 'RANConfigurationUpdateAcknowledge',
  'AMFConfigurationUpdate', 'AMFConfigurationUpdateFailure',
  'InitialUEMessage', 'UplinkNASTransport', 'DownlinkNASTransport',
  'InitialContextSetupRequest', 'InitialContextSetupResponse', 'InitialContextSetupFailure',
  'PDUSessionResourceSetupRequest', 'PDUSessionResourceSetupResponse',
  'PDUSessionResourceModifyRequest', 'PDUSessionResourceModifyResponse',
  'PDUSessionResourceReleaseCommand', 'PDUSessionResourceReleaseResponse',
  'UEContextReleaseRequest', 'UEContextReleaseCommand', 'UEContextReleaseComplete',
];
const S1AP_CARRIERS = ['InitialUEMessage', 'UplinkNASTransport', 'DownlinkNASTransport',
  'InitialContextSetupRequest', 'InitialContextSetupResponse', 'UEContextReleaseCommand', 'UEContextReleaseComplete'];
const compact = (value: string) => value.replace(/[\s_-]/g, '').toLowerCase();
const protocolName = (value: string) => value.trim().toUpperCase();
const foldedCaptureCarrier = (step: Pick<MessageStep, 'protocol' | 'capture'>): string | undefined => {
  const protocol = protocolName(step.protocol);
  if (!['NGAP', 'S1AP'].includes(protocol)) return undefined;
  const line = step.capture?.encapsulation?.split('\n')[0];
  const match = line?.match(/^(?:Same-frame carrier:|同帧承载：)\s*(NGAP|S1AP) · (.+)$/i);
  return match && protocolName(match[1]) === protocol ? match[2] : undefined;
};

/** Return the evidenced outer protocol message, including legacy folded captures. */
export function capturedCarrierName(step: Pick<MessageStep, 'protocol' | 'messageName' | 'capture'>): string {
  const protocol = protocolName(step.protocol);
  const combined = parseNgapNasPresentation(protocol, step.messageName);
  const foldedCarrier = foldedCaptureCarrier(step);
  const foldedPresentation = foldedCarrier ? parseNgapNasPresentation(protocol, foldedCarrier) : undefined;
  const candidate = combined?.carrierName ?? foldedPresentation?.carrierName ?? foldedCarrier ?? step.messageName;
  if (protocol === 'S1AP') {
    return S1AP_CARRIERS.find(name => compact(name) === compact(candidate)) ?? step.messageName;
  }
  return protocol === 'NGAP' ? canonicalNgapCarrierName(candidate) : step.messageName;
}

export function canonicalNgapCarrierName(value: string): string {
  // A known sender-qualified decoder label describes the same NGAP message.
  // Its direction remains on the observation; unknown suffixes stay literal.
  const key = compact(value).match(/^(ngreset(?:acknowledge)?)initiatedby(?:amf|gnb)$/)?.[1] ?? compact(value);
  return NGAP_CARRIERS.find(name => compact(name) === key) ?? value;
}

/** A pure reading projection shared by every source; never rewrites captured identity or IEs. */
export function messagePresentation(step: MessageStep, linkedNasName?: string): MessagePresentation {
  const protocol = protocolName(step.protocol);
  const http = httpMessageInfo(step);
  const combined = parseNgapNasPresentation(protocol, step.messageName);
  const capture = step.capture;
  const decodedNas = capture?.decodedNas;
  const fieldNasName = decodedNasMessageName(capture?.fields || []);
  const semantic = capture?.nasSemantic;
  const radio = protocol === 'RRC' ? capture?.radioNas : undefined;
  const embedded = protocol === 'NGAP' ? capture?.embeddedNas : undefined;
  // Older same-frame folding retained the physical carrier in Truth context
  // and encapsulation, while using the payload name as the display message.
  const foldedCarrier = foldedCaptureCarrier(step);
  const foldedPresentation = foldedCarrier ? parseNgapNasPresentation(step.protocol, foldedCarrier) : undefined;
  const outer = capturedCarrierName(step);
  const result: MessagePresentation = {
    rawName: step.messageName, diagramName: ['NGAP', 'S1AP'].includes(protocol) ? outer : step.messageName,
    detailName: ['NGAP', 'S1AP'].includes(protocol) ? outer : step.messageName, http,
  };
  const foldedPayload = foldedCarrier && foldedCarrier !== step.messageName
    && capture?.fields.some(field => field.type === 'container' && /^NAS-5GS · /.test(field.label) && field.children.length > 0)
    ? step.messageName : undefined;
  // Legacy encapsulation text alone is a label, not a payload hash or forwarding proof.
  const legacyPayload = foldedCarrier && foldedCarrier !== step.messageName ? step.messageName : undefined;
  const undecoded = !fieldNasName && !semantic
    && (radio?.decodeStatus === 'undecoded' || decodedNas?.decodeStatus === 'undecoded');
  const payloadLabel = combined?.nasMessageName ?? foldedPresentation?.nasMessageName;
  const epsNasName = protocol === 'NAS-EPS' && capture?.decoderOccurrence?.id ? step.messageName : undefined;
  const name = semantic?.messageName ?? fieldNasName ?? (undecoded ? payloadLabel ?? 'Payload not decoded'
    : linkedNasName ?? radio?.messageName ?? embedded?.messageName ?? decodedNas?.messageName ?? combined?.nasMessageName ?? epsNasName ?? foldedPayload ?? legacyPayload);
  if (fieldNasName && ['NAS-5GS', 'NAS-EPS'].includes(protocol)) {
    result.diagramName = fieldNasName;
    result.detailName = fieldNasName;
  }
  if (name) {
    const basis = semantic ? semantic.derivation.kind : undecoded ? payloadLabel ? 'decoder_label' : 'undecoded_payload'
      : radio || embedded || decodedNas || fieldNasName || epsNasName || foldedPayload ? 'decoded_payload' : 'decoder_label';
    result.nas = {
      messageName: name, carrierName: outer, basis,
      caption: radio || protocol === 'RRC' ? `NAS payload: ${basis === 'undecoded_payload' ? 'undecoded' : name}`
        : protocol === 'NAS-EPS' ? `UE · NAS ${name}`
        : `${capture?.accessContext?.ue || 'UE'} · NAS ${name}`,
    };
  }
  if (http) {
    const path = http.path?.split('?')[0];
    if (path === '/nnrf-disc/v1/nf-instances') {
      if (http.kind === 'request' && http.method === 'GET') result.diagramName = 'Nnrf_NFDiscovery Request';
      if (http.kind === 'response' && (!http.method || http.method === 'GET')) result.diagramName = 'Nnrf_NFDiscovery Response';
    } else {
      // Compact the recorded label without rewriting its full detail identity.
      // Legacy source placeholders can contain spaces and stay literal.
      const capturedPath = step.messageName.match(/(?:^|\s)(\/(?:\[[^\]]*\]|[^\s])*)/)?.[1]?.split('?')[0];
      if (capturedPath) {
        const parts = capturedPath.split('/').filter(Boolean);
        result.diagramName = parts.length > 2 ? `/${parts[0]}/…/${parts[parts.length - 1]}` : capturedPath;
      }
    }
  }
  return result;
}

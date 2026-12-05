import type { MessageStep } from '../types/ie';
import type { MessageKey } from '../types/ai';
import { capturedCarrierName } from './messagePresentation';
import { httpMessageInfo } from './httpMessage';

const normalizeIdentity = (value: string | undefined): string =>
  String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');

const normalizeRoleExact = (value: string | undefined): string =>
  String(value || '')
    .trim()
    .replace(/^(?:source|destination|from|to|src|dst|[\u6e90\u76ee\u6807\u53d1\u9001\u7aef\u63a5\u6536\u7aef]+)\s*[:\uff1a]?\s*/i, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
;

const normalizeRole = (value: string | undefined): string => normalizeRoleExact(value).replace(/\d+$/, '');

/**
 * Match a captured endpoint to a documentation endpoint without collapsing
 * two explicitly numbered instances into one function. A function-level
 * definition may still match a numbered observation when only one side has
 * an instance suffix (for example UPF#2 -> SMF).
 */
const rolesMatch = (definition: string | undefined, observed: string | undefined): boolean => {
  const expected = normalizeRoleExact(definition);
  const actual = normalizeRoleExact(observed);
  if (!expected || !actual) return false;
  if (expected === actual) return true;
  const expectedInstance = /\d+$/.test(expected);
  const actualInstance = /\d+$/.test(actual);
  return !(expectedInstance && actualInstance) && normalizeRole(expected) === normalizeRole(actual);
};

// TS 38.413 defines these NGAP messages for either peer direction. Keep the
// exception protocol-scoped and identity-scoped; other messages remain strict.
const BIDIRECTIONAL_NGAP_MESSAGES = new Set([
  'ngreset', // 38.413 section 9.2.6.11
  'ngresetacknowledge', // 38.413 section 9.2.6.12
  'errorindication', // 38.413 section 9.2.6.13
]);

const isReversedNgapPeerPair = (candidate: MessageStep, step: CapturedIdentity): boolean => {
  if (normalizeIdentity(step.protocol) !== 'ngap'
    || !BIDIRECTIONAL_NGAP_MESSAGES.has(normalizeIdentity(candidate.messageName))) return false;
  return rolesMatch(candidate.source, step.target) && rolesMatch(candidate.target, step.source)
    && new Set([normalizeRole(candidate.source), normalizeRole(candidate.target)]).size === 2;
};

// Library arrays are replaced on refresh. Build the identity index once per array,
// rather than normalize and scan thousands of definitions for each captured message.
const libraryIdentityIndices = new WeakMap<MessageStep[], Map<string, MessageStep[]>>();
const identityKey = (protocol: string, message: string) => JSON.stringify([protocol, message]);
function identityIndex(library: MessageStep[]) {
  let lookup = libraryIdentityIndices.get(library);
  if (lookup) return lookup;
  lookup = new Map();
  for (const candidate of library) {
    const key = identityKey(normalizeIdentity(candidate.protocol), normalizeIdentity(candidate.messageName));
    const entries = lookup.get(key);
    if (entries) entries.push(candidate);
    else lookup.set(key, [candidate]);
  }
  libraryIdentityIndices.set(library, lookup);
  return lookup;
}

const isUnpublishedDemoDefinition = (candidate: MessageStep): boolean =>
  candidate.librarySource === 'ai' && candidate.id.endsWith('@demo');

type CapturedIdentity = Pick<MessageStep, 'messageId' | 'protocol' | 'messageName' | 'source' | 'target' | 'capture'>;
type HttpRoute = { candidate: MessageStep; pattern: RegExp };
const httpRouteIndices = new WeakMap<MessageStep[], Map<string, HttpRoute[]>>();
const httpRouteKey = (protocol: string, kind: string, method: string, status?: string) =>
  JSON.stringify([protocol, kind, method, status || '']);

function httpRouteIndex(library: MessageStep[]) {
  let lookup = httpRouteIndices.get(library);
  if (lookup) return lookup;
  lookup = new Map<string, HttpRoute[]>();
  for (const candidate of library) {
    if (isUnpublishedDemoDefinition(candidate)) continue;
    const info = httpMessageInfo(candidate);
    const keyMetadata = candidate.messageKey ?? candidate.message_key;
    const metadata = keyMetadata && 'http' in keyMetadata ? keyMetadata.http : undefined;
    if (!info || info.kind === 'unknown' || !info.method || (info.kind === 'response' && !info.status)
      || !metadata || typeof metadata !== 'object' || Array.isArray(metadata)) continue;
    const templates = (metadata as Record<string, unknown>).resource_templates;
    if (!Array.isArray(templates)) continue;
    const key = httpRouteKey(normalizeIdentity(candidate.protocol), info.kind, info.method, info.status);
    for (const template of templates) {
      // Only server-qualified paths supplied by the source-bound library index
      // are eligible. A parameter occupies exactly one nonempty URI segment.
      if (typeof template !== 'string' || !/^\/(?!\/)[^?#\s]+$/.test(template)) continue;
      const segments = template.split('/');
      if (segments.some(segment => segment === '.' || segment === '..'
        || (/[{}]/.test(segment) && !/^\{[^{}\/]+\}$/.test(segment)))) continue;
      const pattern = new RegExp('^' + segments.map(segment => /^\{[^{}\/]+\}$/.test(segment)
        ? '[^/?#]+' : segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('/') + '$');
      const entries = lookup.get(key) ?? [];
      entries.push({ candidate, pattern });
      lookup.set(key, entries);
    }
  }
  httpRouteIndices.set(library, lookup);
  return lookup;
}

function capturedHttpCandidates(step: CapturedIdentity, library: MessageStep[]): MessageStep[] {
  const info = httpMessageInfo(step as MessageStep);
  if (!info || info.kind === 'unknown' || !info.method || !info.path
    || (info.kind === 'response' && !info.status) || (info.kind === 'request' && info.status)) return [];
  // Query values do not identify an OpenAPI route. Keep the captured path and
  // every parameter unchanged; never decode, suffix-match or infer NF roles.
  const path = info.path.split('?')[0];
  if (!/^\/(?!\/)[^#\s]*$/.test(path)) return [];
  const key = httpRouteKey(normalizeIdentity(step.protocol), info.kind, info.method, info.status);
  const routeMatches = (httpRouteIndex(library).get(key) ?? [])
    .filter(({ pattern }) => pattern.test(path));
  const exactPeers = routeMatches.filter(({ candidate }) =>
    rolesMatch(candidate.source, step.source) && rolesMatch(candidate.target, step.target),
  );
  const eligible = exactPeers.length
    ? exactPeers
    : routeMatches.filter(({ candidate }) => httpEndpointRolesMatch(candidate, step, info.kind));
  return [...new Set(eligible.map(({ candidate }) => candidate))];
}

function httpEndpointRolesMatch(
  candidate: MessageStep,
  step: CapturedIdentity,
  kind: 'request' | 'response' | 'unknown',
): boolean {
  const sourceMatches = rolesMatch(candidate.source, step.source);
  const targetMatches = rolesMatch(candidate.target, step.target);
  if (sourceMatches && targetMatches) return true;

  // OpenAPI may identify an endpoint as NF or NF-Consumer. Bind that
  // placeholder only to the independently resolved direct peer; an SCP socket
  // is a proxy hop and cannot stand in for the logical NF endpoint.
  const genericEndpoint = (role: string | undefined) => ['nf', 'nfconsumer'].includes(normalizeRoleExact(role));
  if (kind === 'request' && genericEndpoint(candidate.source)
    && targetMatches && normalizeRole(step.source) && normalizeRole(step.source) !== 'scp') return true;
  if (kind === 'response' && genericEndpoint(candidate.target)
    && sourceMatches && normalizeRole(step.target) && normalizeRole(step.target) !== 'scp') return true;
  return false;
}

const isVoNRMainFlowCapture = (step: Pick<MessageStep, 'capture'>): boolean =>
  step.capture?.trainingScope?.ruleset === 'vonr-main-flow-v2'
  && step.capture.trainingScope.classification === 'main_flow';

/** Demo IDs and their primary references are not published Truth identities. */
export function withoutUnpublishedDemoIdentity(step: MessageStep): MessageStep {
  if (!step.messageId?.endsWith('@demo')) return step;
  if (isVoNRMainFlowCapture(step)) return step;
  const { messageId: _messageId, primary_ref: _primaryRef, ...identity } = step;
  return identity;
}

function protocolKeysForCapture(step: Pick<MessageStep, 'protocol' | 'capture'>): string[] {
  const protocol = normalizeIdentity(step.protocol);
  const isCxDiameter = protocol === 'diameter'
    && step.capture?.encapsulation?.toLowerCase() === 'cx-diameter.pcap';
  return isCxDiameter ? [protocol, normalizeIdentity('DIAMETER-Cx')] : [protocol];
}

function messageKeyForCapture(step: Pick<MessageStep, 'protocol' | 'messageName' | 'capture'>): string {
  const isCxDiameter = normalizeIdentity(step.protocol) === 'diameter'
    && step.capture?.encapsulation?.toLowerCase() === 'cx-diameter.pcap';
  const message = isCxDiameter ? step.messageName.replace(/^Command Code:\s*/i, '')
    : capturedCarrierName(step);
  const diameterCommand = normalizeIdentity(step.protocol) === 'diameter'
    ? message.replace(/^Command Code:\s*/i, '').replace(/^3GPP-/i, '') : message;
  return normalizeIdentity(diameterCommand);
}

const distinctObservedPeers = (step: CapturedIdentity): boolean => {
  const source = normalizeRoleExact(step.source);
  const target = normalizeRoleExact(step.target);
  return Boolean(source && target && source !== target);
};

const matchesGenericPeerRole = (definition: string | undefined, observed: string | undefined,
  step: CapturedIdentity, genericRole: string): boolean =>
  normalizeRoleExact(definition) === genericRole && Boolean(normalizeRoleExact(observed))
    && distinctObservedPeers(step);

const matchesDiameterRole = (definition: string | undefined, observed: string | undefined): boolean =>
  rolesMatch(definition, observed)
  || (normalizeRole(definition) === 'mme' && normalizeRole(observed) === 'sgsnmme');

const matchesPfcpRole = (definition: string | undefined, observed: string | undefined,
  step: CapturedIdentity): boolean => {
  if (rolesMatch(definition, observed)) return true;
  const expected = normalizeRole(definition);
  const actual = normalizeRole(observed);
  if (['cp', 'cpf', 'smf'].includes(expected) && /^(?:smf|sgw[cp]|pgw[cp])$/.test(actual)) return true;
  if (['up', 'upf'].includes(expected) && /^(?:upf|sgwu|pgwu)$/.test(actual)) return true;
  return matchesGenericPeerRole(definition, observed, step, 'pfcpentitya')
    || matchesGenericPeerRole(definition, observed, step, 'pfcpentityb');
};

const matchesGtpv2Role = (definition: string | undefined, observed: string | undefined,
  step: CapturedIdentity): boolean => {
  if (rolesMatch(definition, observed)
    || (normalizeRole(definition) === 'mme' && normalizeRole(observed) === 'sgsnmme')) return true;
  const genericRole = normalizeRoleExact(definition);
  return (genericRole === 'gtpv2csender' || genericRole === 'gtpv2creceiver')
    && matchesGenericPeerRole(definition, observed, step, genericRole);
};

const matchesGtpuRole = (definition: string | undefined, observed: string | undefined,
  step: CapturedIdentity, endpointRole: string): boolean =>
  rolesMatch(definition, observed)
  || matchesGenericPeerRole(definition, observed, step, endpointRole);

function messageKeysForCapture(step: Pick<MessageStep, 'protocol' | 'messageName' | 'capture'>): string[] {
  const keys = [messageKeyForCapture(step)];
  const protocol = normalizeIdentity(step.protocol);
  // TS 29.281 §7.1 defines the G-PDU as the GTP-U header plus its T-PDU;
  // dissectors commonly expose the encapsulated user packet as the message label.
  if (protocol === 'gtpu' && keys[0] === 'tpdu') keys.push('gpdu');
  if (protocol === 'ngap') {
    const initiatedByPeer = keys[0].replace(/initiatedby(?:amf|gnb)$/, '');
    if (initiatedByPeer && !keys.includes(initiatedByPeer)) keys.push(initiatedByPeer);
  }
  if (protocol !== 'ngap' && protocol !== 's1ap') return keys;
  const separator = step.messageName.indexOf('/');
  if (separator <= 0 || separator === step.messageName.length - 1) return keys;
  const carrier = normalizeIdentity(step.messageName.slice(0, separator));
  if (carrier && !keys.includes(carrier)) keys.push(carrier);
  return keys;
}

export function findMessageLibraryCandidates(
  step: CapturedIdentity,
  index: MessageStep[],
): MessageStep[] {
  const protocols = protocolKeysForCapture(step);
  const messages = messageKeysForCapture(step);
  if (!protocols[0] || !messages.some(Boolean)) return [];

  if (step.messageId && !step.capture?.messageIds.includes(step.messageId)) {
    // Captures may use a wire URL and proxy endpoints instead of the library's
    // operation name and logical producer. An exact, scoped VoNR Truth ID is
    // also valid for demo-generated definitions persisted from this capture.
    const allowDemoIdentity = isVoNRMainFlowCapture(step);
    const byId = index.filter(candidate => candidate.id === step.messageId
      && protocols.includes(normalizeIdentity(candidate.protocol))
      && (!isUnpublishedDemoDefinition(candidate) || allowDemoIdentity));
    if (byId.length === 1) return byId;
  }

  // Captured HTTP identity comes from decoded headers/correlation, not a title.
  // Unknown or conflicting wire identity must not fall back to name equality.
  if (step.capture && httpMessageInfo(step as MessageStep)) return capturedHttpCandidates(step, index);

  const lookup = identityIndex(index);
  const sameMessage = [...new Set(protocols.flatMap(protocol => messages.flatMap(message =>
    message ? lookup.get(identityKey(protocol, message)) ?? [] : [])))];

  const source = normalizeRole(step.source);
  const target = normalizeRole(step.target);
  if (!source || !target) return [];

  const exact = sameMessage.filter(candidate =>
    !isUnpublishedDemoDefinition(candidate)
      && rolesMatch(candidate.source, step.source)
      && rolesMatch(candidate.target, step.target),
  );
  if (exact.length) return exact;
  const reverseNgapPeers = sameMessage.filter(candidate => !isUnpublishedDemoDefinition(candidate)
    && isReversedNgapPeerPair(candidate, step));
  if (reverseNgapPeers.length) return reverseNgapPeers;
  if (protocols[0] === 's1ap') {
    // Saved EPC traces may label their combined core endpoint SGSN-MME.
    // Match S1AP documentation authored for the MME role without relabeling
    // the captured node or allowing the reverse role mapping.
    const matchesS1apRole = (definition: string, observed: string) =>
      rolesMatch(definition, observed) || (normalizeRole(definition) === 'mme' && normalizeRole(observed) === 'sgsnmme');
    return sameMessage.filter(candidate => !isUnpublishedDemoDefinition(candidate)
      && matchesS1apRole(candidate.source, step.source)
      && matchesS1apRole(candidate.target, step.target));
  }
  if (protocols[0] === 'gtpv2c') {
    // EPC captures use the combined SGSN-MME lane for GTPv2-C exchanges too.
    // The documented MME role applies in either endpoint position, while the
    // captured lane and the opposite endpoint must still match exactly.
    return sameMessage.filter(candidate => !isUnpublishedDemoDefinition(candidate)
      && matchesGtpv2Role(candidate.source, step.source, step)
      && matchesGtpv2Role(candidate.target, step.target, step));
  }
  if (protocols[0] === 'gtpu') {
    return sameMessage.filter(candidate => !isUnpublishedDemoDefinition(candidate)
      && matchesGtpuRole(candidate.source, step.source, step, 'ingressgtpuendpoint')
      && matchesGtpuRole(candidate.target, step.target, step, 'egressgtpuendpoint'));
  }
  if (protocols[0] === 'diameter') {
    return sameMessage.filter(candidate => !isUnpublishedDemoDefinition(candidate)
      && matchesDiameterRole(candidate.source, step.source)
      && matchesDiameterRole(candidate.target, step.target));
  }
  if (protocols[0] !== 'pfcp') return exact;
  // PFCP's documented CPF/UPF roles cover EPC control/user-plane functions
  // as well as 5GC SMF/UPF names; the observation's lane identity is retained.
  return sameMessage.filter(candidate => !isUnpublishedDemoDefinition(candidate)
    && matchesPfcpRole(candidate.source, step.source, step)
    && matchesPfcpRole(candidate.target, step.target, step));
}

export type MessageLibraryMatchDiagnostic = {
  status: 'matched' | 'ambiguous' | 'unmatched';
  reason: 'unique_identity' | 'multiple_identities' | 'missing_identity_definition'
    | 'missing_source_qualified_route' | 'documented_method_mismatch'
    | 'documented_transaction_variant_missing' | 'route_endpoint_mismatch'
    | 'incomplete_observation_identity' | 'documented_endpoint_mismatch';
  candidates: MessageStep[];
};

/** Explain the shared matcher result without changing its eligibility rules. */
export function diagnoseMessageLibraryMatch(
  step: CapturedIdentity,
  index: MessageStep[],
): MessageLibraryMatchDiagnostic {
  const candidates = findMessageLibraryCandidates(step, index);
  if (candidates.length === 1) return { status: 'matched', reason: 'unique_identity', candidates };
  if (candidates.length > 1) return { status: 'ambiguous', reason: 'multiple_identities', candidates };

  const protocols = protocolKeysForCapture(step);
  if (step.capture && httpMessageInfo(step as MessageStep)) {
    const info = httpMessageInfo(step as MessageStep);
    if (!info || info.kind === 'unknown' || !info.method || !info.path
      || (info.kind === 'response' && !info.status)
      || (info.kind === 'request' && info.status)) {
      return { status: 'unmatched', reason: 'incomplete_observation_identity', candidates };
    }
    if (!normalizeRole(step.source) || !normalizeRole(step.target)) {
      return { status: 'unmatched', reason: 'incomplete_observation_identity', candidates };
    }
    const path = info.path.split('?')[0];
    if (!/^\/(?!\/)[^#\s]*$/.test(path)) {
      return { status: 'unmatched', reason: 'incomplete_observation_identity', candidates };
    }
    const key = httpRouteKey(normalizeIdentity(step.protocol), info.kind, info.method, info.status);
    const routes = httpRouteIndex(index).get(key) ?? [];
    if (!routes.some(route => route.pattern.test(path))) {
      const pathRoutes = [...httpRouteIndex(index).entries()]
        .filter(([routeKey]) => JSON.parse(routeKey)[0] === normalizeIdentity(step.protocol))
        .flatMap(([, entries]) => entries)
        .filter(route => route.pattern.test(path));
      if (pathRoutes.length) {
        const sameMethod = pathRoutes.some(({ candidate }) =>
          httpMessageInfo(candidate)?.method === info.method);
        return { status: 'unmatched',
          reason: sameMethod ? 'documented_transaction_variant_missing' : 'documented_method_mismatch',
          candidates };
      }
      return { status: 'unmatched', reason: 'missing_source_qualified_route', candidates };
    }
    return { status: 'unmatched', reason: 'route_endpoint_mismatch', candidates };
  }

  const messages = messageKeysForCapture(step);
  const lookup = identityIndex(index);
  const sameMessage = [...new Set(protocols.flatMap(protocol => messages.flatMap(message =>
    message ? lookup.get(identityKey(protocol, message)) ?? [] : [])))]
    .filter(candidate => !isUnpublishedDemoDefinition(candidate));
  if (!sameMessage.length) return { status: 'unmatched', reason: 'missing_identity_definition', candidates };
  if (!normalizeRole(step.source) || !normalizeRole(step.target)) {
    return { status: 'unmatched', reason: 'incomplete_observation_identity', candidates };
  }
  return { status: 'unmatched', reason: 'documented_endpoint_mismatch', candidates };
}

export function findMessageLibraryReference(
  step: CapturedIdentity,
  index: MessageStep[],
): MessageStep | null {
  const matches = findMessageLibraryCandidates(step, index);
  return matches.length === 1 ? matches[0] : null;
}

const MESSAGE_TYPES: Record<string, string> = {
  ACK: 'Acknowledge',
  ACKNOWLEDGE: 'Acknowledge',
  ACKNOWLEDGEMENT: 'Acknowledge',
  ACKNOWLEDGMENT: 'Acknowledge',
  COMMAND: 'Command',
  COMPLETE: 'Complete',
  COMPLETION: 'Complete',
  CONFIRM: 'Confirm',
  CONFIRMATION: 'Confirm',
  FAILURE: 'Failure',
  INDICATION: 'Indication',
  NOTIFICATION: 'Notification',
  REJECT: 'Reject',
  REQUEST: 'Request',
  RESPONSE: 'Response',
};

const messageNameForKey = (value: string): string => value
  .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
  .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
  .replace(/[._-]+/g, ' ')
  .replace(/\s+/g, ' ')
  .trim()
  .toUpperCase();

const officialRole = (value: string | undefined): string | null => {
  const role = String(value || '')
    .trim()
    .replace(/^(?:source|destination|from|to|src|dst|[\u6e90\u76ee\u6807\u53d1\u9001\u7aef\u63a5\u6536\u7aef]+)\s*[:\uff1a]?\s*/i, '')
    .replace(/[-_ #]?\d+$/, '')
    .trim();
  return /^[A-Za-z][A-Za-z0-9_-]*$/.test(role) ? role : null;
};

export function buildCaptureMessageKey(
  step: Pick<MessageStep, 'messageKey' | 'message_key' | 'protocol' | 'messageName' | 'source' | 'target' | 'from_role' | 'to_role'>,
  index: MessageStep[],
): MessageKey | null {
  const explicit = step.messageKey ?? step.message_key;
  if (explicit && [explicit.family, explicit.protocol, explicit.message, explicit.type, explicit.from, explicit.to].every(value => String(value || '').trim())) {
    return { ...explicit } as MessageKey;
  }

  const protocol = step.protocol.trim();
  const normalizedProtocol = normalizeIdentity(protocol);
  const protocolEntries = index.filter(candidate => normalizeIdentity(candidate.protocol) === normalizedProtocol
    && !isUnpublishedDemoDefinition(candidate));
  const families = [...new Set(protocolEntries.map(candidate => candidate.messageKey?.family).filter((value): value is string => Boolean(value)))];
  const message = messageNameForKey(step.messageName);
  const suffix = message.split(' ').at(-1) || '';
  const type = MESSAGE_TYPES[suffix];
  const from = officialRole(step.from_role || step.source);
  const to = officialRole(step.to_role || step.target);

  if (!families.length || new Set(families).size !== 1 || !message || !type || !from || !to) return null;

  const releases = [...new Set(protocolEntries.map(candidate => candidate.messageKey?.release).filter((value): value is string => Boolean(value)))];
  return {
    family: families[0], protocol, message, type, from, to,
    ...(releases.length === 1 ? { release: releases[0] } : {}),
  };
}

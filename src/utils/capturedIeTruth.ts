import type { IENode, IETruthEvidence, MessageStep, PrimaryRef } from '../types/ie';

export interface CapturedIeMessageScope {
  node: IENode;
  path: string[];
  nodeIds: string[];
  skipNodeIds: string[];
  protocol: string;
  messageName: string;
  source: string;
  target: string;
}

export interface MissingIeTruthOptions {
  pathPrefix?: string[];
  nodeIdPrefix?: string[];
  skipNodePaths?: string[][];
}

export interface CapturedIeTruthScope {
  nodeIds: string[];
  truth: IENode[];
  primaryRef?: PrimaryRef;
}

export interface MissingIeTruthTarget {
  node: IENode;
  path: string[];
  nodeIds: string[];
  definition?: IENode;
}

export interface CapturedIeTruthField {
  nodeIds: string[];
  description: string;
  basis: 'normative_source' | 'protocol_knowledge' | 'structural_position' | 'unknown';
  confidence: 'low' | 'medium' | 'high';
  evidence?: Omit<IETruthEvidence, 'basis' | 'confidence'>;
}

export interface CapturedIeTruth {
  status: 'truth';
  evidence: {
    status: 'available' | 'unavailable';
    reference: string;
    scope?: 'ie_definition' | 'message_definition' | 'unavailable';
    sourceFile?: string;
    sourceSha256?: string;
    sourceHasSemanticText?: boolean;
    documentVersion?: string;
  };
  fields: CapturedIeTruthField[];
}

const normalizeIeName = (value: string): string => value
  .replace(/\s*\(\d+\)\s*$/, '')
  .toLocaleLowerCase()
  .replace(/[^a-z0-9]/g, '');

const ieNameAliasGroups = [
  ['ecgi', 'eutrancellglobalidentifier'],
  ['ngksi', 'naskeysetidentifier'],
];

const capturedIeNameVariants = (label: string): string[] => {
  const variants = new Set<string>();
  const add = (value: string) => {
    const name = normalizeIeName(value);
    if (!name) return;
    variants.add(name);
    for (const aliases of ieNameAliasGroups) {
      if (aliases.includes(name)) aliases.forEach(alias => variants.add(alias));
    }
  };

  // HTTP/2 decoder containers include both the field name and value in this
  // label. Use only the decoded header name for Truth identity matching.
  const http2HeaderName = label.match(/^Header:\s*((?::[A-Za-z0-9-]+)|[^:]+)\s*:/i)?.[1];
  if (http2HeaderName) add(http2HeaderName.trim());

  add(label);
  const messageIdentity = label.match(/^\s*Message type:\s*([^(]+?)\s*\(0x[0-9a-f]+\)\s*$/i)?.[1];
  if (messageIdentity) add(`${messageIdentity.trim()} message identity`);
  const avpName = label.match(/^\s*AVP:\s*([^()]+)\(\d+\)/i)?.[1];
  if (avpName) add(avpName.trim());
  // Decoder leaves commonly use "IEName: captured value" as their label.
  // Match the field name only; packet values must not form part of its identity.
  if (!/^\s*item\s+\d+\s*:/i.test(label)) {
    const fieldName = label.match(/^\s*([A-Za-z][A-Za-z0-9_ /-]*?)\s*:/)?.[1];
    if (fieldName) add(fieldName);
  }
  const itemName = label.match(/^\s*item\s+\d+\s*:\s*(.+)$/i)?.[1];
  if (itemName) {
    add(itemName);
    add(itemName.replace(/^id[-_:]?/i, ''));
  }
  add(label.replace(/^id[-_:]?/i, ''));
  return [...variants];
};

const appendDescription = (captured: string | undefined, annotation: string): string => {
  if (!captured) return annotation;
  if (captured.includes(annotation)) return captured;
  return `${captured}\n\n${annotation}`;
};

const stripUnboundTruthReferences = (description: string): string => {
  const clean = description
    .split(/\r?\n/)
    .filter(line => !/^\s*(?:Origin|Source|Reference|Citation)\s*:/i.test(line))
    .join('\n')
    .replace(/\[[^\]]*\]\(\s*(?:https?:\/\/|www\.)[^)]*\)/gi, '')
    .replace(/(?:https?:\/\/|www\.)[^\s<>()]+/gi, '')
    .replace(/\b(?:(?:3GPP|ETSI)\s+)?(?:TS|TR)\s*\d{2,3}\.\d{3}(?:\s*(?:§|section|clause)\s*\d+(?:\.\d+)*(?:[a-z])?)?|\bRFC\s*\d+\b/gi, '')
    .replace(/\b(?:see|refer to)\s*(?=[.,;:]|$)/gi, '')
    .replace(/\(\s*[\[\],;:]*\s*\)|\[\s*[(),;:.]*\s*\]/g, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/\s+([,.;:])/g, '$1')
    .replace(/([.!?])(?:[.,;:])+/g, '$1')
    .trim();
  return /^[.,;:]+$/.test(clean) ? '' : clean;
};

const isDisplayHintLine = (line: string): boolean =>
  /^\s*(?:Owner NE|Origin|Why)\s*:/i.test(line) || /^\s*\(\s*(?:format|len|enum)=/i.test(line);

const referenceOnlyTruthPatterns = [
  /^ie\s+(?:item|container|entry)\s+carrying\b[^,]+$/i,
  /^(?:the\s+)?[\w\s'-]+\s+information\s+element\s+in\s+the\s+.+message\.?$/i,
  /^container\s+for\s+(?:the\s+)?[\w\s'-]+\s+(?:information\s+element|ie)\b.*\b(?:in|of|listed|carried)\b.+$/i,
  /^carries\s+(?:the\s+)?[\w\s'-]+\s+ie\s+in\s+the\s+.+message\.?$/i,
  /^identifies\s+(?:this\s+)?(?:information\s+element|ie)\s+as\b.+$/i,
  /^.+\s+is\s+the\s+[\w-]+\s+field\s+of\s+.+,\s*defined\s+by\s+(?:ts\s*)?\d+\.\d+\s+section\s+[\w./#-]+\.?$/i,
  /^ASN\.1 message field\.?$/i,
  /^.+\s+as\s+specified\s+by\s+(?:ts\s*)?(?:\d+\.\d+\s+)?section\s+\d+(?:\.\d+)+\.?$/i,
];

export const hasMeaningfulIeTruth = (description?: string): boolean => {
  const summary = (description ? stripUnboundTruthReferences(description) : '')
    ?.split(/\r?\n/)
    .filter(line => !isDisplayHintLine(line))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!summary) return false;
  return !referenceOnlyTruthPatterns.some(pattern => pattern.test(summary));
};

const removeWeakIeTruthSummary = (description?: string): string | undefined => {
  if (!description) return undefined;
  const lines = description.split(/\r?\n/);
  const summaryIndex = lines.findIndex(line => line.trim() && !isDisplayHintLine(line));
  if (summaryIndex < 0 || hasMeaningfulIeTruth(lines[summaryIndex])) return description;
  const remaining = lines.filter((_line, index) => index !== summaryIndex).join('\n').trim();
  return remaining || undefined;
};

const isJsonArrayPosition = (node: IENode): node is IENode & { arrayIndex: number } =>
  Number.isInteger(node.arrayIndex) && node.arrayIndex! >= 0 && node.label.trim() === String(node.arrayIndex);

const jsonArrayPositionTruth = (index: number) => ({
  description: `Zero-based index ${index} identifying this element's position in the decoded JSON array.`,
  evidence: {
    basis: 'structural_position' as const,
    confidence: 'high' as const,
    status: 'unavailable' as const,
    sourceHasSemanticText: false,
    scope: 'unavailable' as const,
  },
});

const separateDescriptions = (node: IENode) => ({
  decoderDescription: node.decoderDescription || (node.descriptionSource === 'truth' ? undefined : node.description),
  truthDescription: node.decoderDescription || node.descriptionSource === 'truth' ? node.description : undefined,
});

const buildTruthIndex = (truth: IENode[], recursive = true): Map<string, IENode[]> => {
  const truthByName = new Map<string, IENode[]>();
  const indexTruth = (nodes: IENode[]) => {
    for (const node of nodes) {
      const keys = new Set([node.label, ...(node.truthAliases || [])].map(normalizeIeName).filter(Boolean));
      for (const key of keys) {
        const entries = truthByName.get(key) || [];
        entries.push(node);
        truthByName.set(key, entries);
      }
      if (recursive && node.type === 'container') indexTruth(node.children);
    }
  };
  indexTruth(truth);
  return truthByName;
};

const matchingTruthDefinitions = (node: IENode, truthByName: Map<string, IENode[]>): Set<IENode> => {
  const matches = new Set<IENode>();
  for (const name of capturedIeNameVariants(node.label)) {
    for (const candidate of truthByName.get(name) || []) matches.add(candidate);
  }
  return matches;
};

const isProtocolIeEntry = (label: string): boolean => /^\s*item\s+\d+\s*:\s*id[-_:]?\S+/i.test(label);

const isProtocolIeList = (node: IENode): boolean =>
  node.type === 'container'
  && /^\s*protocolies\b/i.test(node.label)
  && node.children.some(child => isProtocolIeEntry(child.label));

const containsProtocolIeList = (nodes: IENode[]): boolean => nodes.some(node =>
  isProtocolIeList(node) || (node.type === 'container' && containsProtocolIeList(node.children)),
);

/** Match an exact retained decoder subtree, including byte provenance, never just equal NAS values. */
export function capturedDecoderSubtreeAlias(captured: IENode[], payload: IENode): string | undefined {
  const description = payload.decoderDescription || payload.description || '';
  if (!/^Wireshark: [^;]+; byte offset=\d+; size=[1-9]\d*(?:;|$)/.test(description)) return undefined;
  const signature = (value: unknown): string => {
    if (Array.isArray(value)) return '[' + value.map(signature).join(',') + ']';
    if (value && typeof value === 'object') return '{' + Object.entries(value)
      .filter(([key]) => key !== 'id' && key !== 'isExpanded')
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, child]) => JSON.stringify(key) + ':' + signature(child)).join(',') + '}';
    return JSON.stringify(value);
  };
  const expected = signature(payload);
  const matches: string[] = [];
  const visit = (nodes: IENode[]) => nodes.forEach(node => {
    if (signature(node) === expected) matches.push(node.id);
    if (node.type === 'container') visit(node.children);
  });
  visit(captured);
  return matches.length === 1 ? matches[0] : undefined;
}

/** Reading view contains observed IEs, rather than the decoder's protocol framing. */
export function capturedIeReadingNodes(captured: IENode[]): IENode[] {
  // Radio carriers need the same alias handling even without an ASN.1 IE list.
  const counts = new Map<string, number>();
  const index = (nodes: IENode[]) => nodes.forEach(node => {
    counts.set(node.id, (counts.get(node.id) || 0) + 1);
    if (node.type === 'container') index(node.children);
  });
  index(captured);
  const removeBoundAliases = (nodes: IENode[]): IENode[] => nodes.flatMap<IENode>(node => {
    if (node.type !== 'container') return [node];
    if (node.readingAliasOf && counts.get(node.readingAliasOf) === 1) return [];
    const children = removeBoundAliases(node.children);
    return children === node.children ? [node] : [{ ...node, children }];
  });
  captured = removeBoundAliases(captured);
  const isPayloadLayer = (node: IENode) => node.type === 'container' && (node.id.startsWith('layer-')
    || /^(?:Non-Access-Stratum|NAS 5GS|NAS-5GS|NAS-EPS|Derived NAS-5GS)/i.test(node.label));
  const entries: IENode[] = [];
  const collectEntries = (nodes: IENode[]) => {
    for (const node of nodes) {
      if (isProtocolIeEntry(node.label)) entries.push(node);
      else if (node.type === 'container' && !isPayloadLayer(node)) collectEntries(node.children);
    }
  };
  collectEntries(captured);
  if (entries.length) {
    // Protocol IE extraction must not drop separately decoded sibling layers.
    // An embedded payload already under an IE stays there exactly once.
    const retained = new Set<string>();
    const remember = (nodes: IENode[]) => nodes.forEach(node => {
      retained.add(node.id);
      if (node.type === 'container') remember(node.children);
    });
    remember(entries);
    const payloads: IENode[] = [];
    const collectPayloads = (nodes: IENode[]) => nodes.forEach(node => {
      if (retained.has(node.id)) return;
      if (node.type === 'container' && node.readingAliasOf && retained.has(node.readingAliasOf)) return;
      if (isPayloadLayer(node)) {
        payloads.push(node);
        remember([node]);
      } else if (node.type === 'container') collectPayloads(node.children);
    });
    collectPayloads(captured);
    return [...entries, ...payloads];
  }

  // Inner HTTP/SIP belongs to the retained G-PDU, not the outer message.
  // Their ordinary-reading shortcuts must not discard its GTP header/layer.
  if (captured.some(node => node.id.startsWith('layer-gtpu-payload-'))) return captured;
  const find = (nodes: IENode[], pattern: RegExp): IENode | undefined => {
    for (const node of nodes) {
      if (pattern.test(node.label)) return node;
      const child = node.type === 'container' ? find(node.children, pattern) : undefined;
      if (child) return child;
    }
  };
  const headers = find(captured, /^Message Header$/i);
  if (headers?.type === 'container') {
    const body = find(captured, /^Message Body$/i);
    // SDP can be a sibling protocol tree rather than a child of the SIP body.
    const sdp = find(captured, /^Session Description Protocol(?:\s|$)/i);
    const payload = body?.type === 'container' && body.children.length ? body.children : [];
    const contains = (nodes: IENode[], id: string): boolean => nodes.some(node => node.id === id
      || (node.type === 'container' && contains(node.children, id)));
    return [...headers.children.filter(node => !/^Generated |^Resent Packet/i.test(node.label)),
      ...payload, ...(sdp && !contains(payload, sdp.id) ? [sdp] : [])];
  }
  const json = find(captured, /^JSON payload\b/i);
  if (json?.type === 'container') return json.children;
  const httpHeaders: IENode[] = [];
  const collectHttpHeaders = (nodes: IENode[]) => nodes.forEach(node => {
    if (node.type !== 'container') return;
    if (/^(?:SCP relay segment|SCP relay raw decode|SCP \u4e2d\u8f6c\u6bb5\u539f\u59cb\u89e3\u7801)/.test(node.label)) return;
    if (/^Header:\s/.test(node.label) && node.children.some(child =>
      /Wireshark: http2\.header\.name;/.test(child.decoderDescription || child.description || ''))) httpHeaders.push(node);
    else collectHttpHeaders(node.children);
  });
  collectHttpHeaders(captured);
  if (httpHeaders.length) return httpHeaders;
  const protocol = captured.find(node => node.type === 'container' &&
    /^(?:Diameter Protocol|Packet Forwarding Control Protocol|Non-Access-Stratum|NAS 5GS)/i.test(node.label));
  if (protocol?.type === 'container' && /^Diameter Protocol$/i.test(protocol.label)) {
    return protocol.children.filter(node => /^\s*AVP:/i.test(node.label));
  }
  if (protocol?.type === 'container') return protocol.children.filter(node =>
    !/^(?:Answer In|Request In|Response In|Time from request|Generated |\.*\s*Extension Bit)/i.test(node.label));
  return captured.filter(node => !/^(?:SCP relay segment|SCP relay raw decode|SCP \u4e2d\u8f6c\u6bb5\u539f\u59cb\u89e3\u7801|Application Protocol|EUTRAN X2 Application Protocol \(X2AP\)|NGAP-PDU|X2AP-PDU|S1AP-PDU)/i.test(node.label));
}

export const capturedIeReadingLabel = (node: IENode): string => node.displayLabel || node.label
  .replace(/^[01.\s]+\s=\s*/, '')
  .replace(/^\s*Item\s+\d+:\s*id-?/i, '')
  .replace(/^AVP:\s*([^()]+)\(\d+\).*$/i, '$1')
  .replace(/^([A-Za-z][A-Za-z0-9_-]*):\s.*$/, '$1');

/** Removes values embedded in decoder labels before a label enters an AI request. */
export function capturedIeTruthLabel(label: string): string {
  const clean = label.slice(0, 240);
  const httpHeader = clean.match(/^Header:\s*((?::[\w-]+)|[^:]+):/i)?.[1];
  if (httpHeader) return httpHeader.trim();
  if (/^\s*item\s+\d+\s*:\s*id[-_:]?\S+/i.test(clean)) return clean;
  const diameterAvp = clean.match(/^AVP:\s*([^()]+)\(\d+\)/i);
  if (diameterAvp) return diameterAvp[1].trim();
  const valueLabel = clean.match(/^([^:]+):\s*(.*)$/);
  if (!valueLabel) return clean;
  const field = valueLabel[1].trim();
  if (/^(?:message type|extended protocol discriminator|security header type)$/i.test(field)) return clean;
  return field;
}

/** Finds decoded NAS messages in access signaling and keeps their N1 roles. */
export function findEmbeddedNasMessageScopes(
  captured: IENode[],
  outerMessage: Pick<MessageStep, 'protocol' | 'source' | 'target'> & Pick<Partial<MessageStep>, 'capture'>,
): CapturedIeMessageScope[] {
  const protocol = normalizeIeName(outerMessage.protocol);
  if (protocol !== 'ngap' && protocol !== 'rrc') return [];
  const toNasRole = (role: string) => /^(?:gnb|ngran|ngranode)(?:[\s_-]*\d+)?$/i.test(role.trim()) ? 'UE' : role;
  const source = protocol === 'rrc' ? (/^UE\b/i.test(outerMessage.source) ? 'UE' : 'AMF') : toNasRole(outerMessage.source);
  const target = protocol === 'rrc' ? (/^UE\b/i.test(outerMessage.source) ? 'AMF' : 'UE') : toNasRole(outerMessage.target);
  if (!source || !target || normalizeIeName(source) === normalizeIeName(target)) return [];

  const findLabel = (node: IENode, pattern: RegExp): string | undefined => {
    if (pattern.test(node.label)) return node.label;
    if (node.type !== 'container') return undefined;
    for (const child of node.children) {
      const match = findLabel(child, pattern);
      if (match) return match;
    }
    return undefined;
  };

  const scopes: CapturedIeMessageScope[] = [];
  const visit = (nodes: IENode[], path: string[], nodeIds: string[], nasLayer?: { node: IENode; nodeIds: string[] }) => {
    for (const node of nodes) {
      const nextPath = [...path, node.label];
      const nextNodeIds = [...nodeIds, node.id];
      const nextNasLayer = /^(?:Non-Access-Stratum 5GS \(NAS\)PDU\b|nas-5gs$)/i.test(node.label)
        ? { node, nodeIds: nextNodeIds } : nasLayer;
      if (node.type === 'container' && /^(?:Plain|Security protected) NAS 5GS Message\b/i.test(node.label)) {
        const securityEnvelope = /security protected/i.test(node.label);
        const messageType = (findLabel(node, /^Message type:\s*(.+)$/i)
          || (securityEnvelope && nextNasLayer ? findLabel(nextNasLayer.node, /^Message type:\s*(.+)$/i) : undefined))
          ?.match(/^Message type:\s*(.+)$/i)?.[1];
        const messageName = messageType?.replace(/\s*\(0x[0-9a-f]+\)\s*$/i, '').trim()
          || (protocol === 'rrc' && outerMessage.capture?.radioNas?.decodeStatus !== 'undecoded'
            ? outerMessage.capture?.radioNas?.messageName : undefined);
        if (messageName) {
          scopes.push({
            node: securityEnvelope ? { ...node, children: node.children.filter(child =>
              !findLabel(child, /^Plain NAS 5GS Message\b/i)) } : node,
            path: nextPath,
            nodeIds: nextNodeIds,
            skipNodeIds: nextNasLayer?.nodeIds || nextNodeIds,
            // The library stores both 5GMM and 5GSM definitions under NAS-5GS.
            protocol: 'NAS-5GS',
            messageName,
            source,
            target,
          });
        }
      }
      if (node.type === 'container') visit(node.children, nextPath, nextNodeIds, nextNasLayer);
    }
  };
  visit(captured, [], []);
  return scopes;
}

/** Project decoded payloads into a reading tree; never modify the capture itself. */
export function capturedIeReadingTree(captured: IENode[]): IENode[] {
  const helper = /^(?:per\.(?:choice_index|enum_index|optional_field_bit|extension_bit|sequence_of_length)|Enumerated Index|Choice Index|Open Type Length|Sequence(?:-of)? Length|.*Extension (?:Present )?Bit|.*Optional Field Bit)(?:\s*:|$)/i;
  const wrapper = /^(?:ProtocolIE-Field|value|nas-5gs|Non-Access-Stratum 5GS \(NAS\)PDU|Plain NAS 5GS Message|Security protected NAS 5GS message|nr-rrc|nr-rrc\.(?:(?:BCCH_BCH|BCCH_DL_SCH|DL_CCCH|UL_CCCH|DL_DCCH|UL_DCCH)_Message_element|message_tree|c1_tree))$/i;
  const project = (nodes: IENode[], parentLabel = ''): IENode[] => nodes.flatMap(node => {
    if (helper.test(node.label) || /^Generated Call-ID\s*:/i.test(node.label)) return [];
    if (node.type === 'container') {
      const avpName = node.label.match(/^\s*AVP:\s*([^()]+)\(\d+\)/i)?.[1]?.trim();
      if (avpName) {
        const value = node.children.find(child => child.type === 'leaf'
          && normalizeIeName(child.label.split(':', 1)[0]) === normalizeIeName(avpName));
        if (value?.type === 'leaf') {
          const projected = project([value], parentLabel);
          return projected.map(field => ({
            ...field,
            displayLabel: field.displayLabel || avpName,
            description: node.description || field.description,
            descriptionSource: node.description ? node.descriptionSource : field.descriptionSource,
            truthReference: node.truthReference || field.truthReference,
            ieDefinitionReference: node.ieDefinitionReference || field.ieDefinitionReference,
            ieDefinitionReferences: node.ieDefinitionReferences || field.ieDefinitionReferences,
            truthEvidence: node.truthEvidence || field.truthEvidence,
            paramOrigin: node.paramOrigin || field.paramOrigin,
          }));
        }
      }
    }
    if (node.type === 'container' && /^Header:\s/.test(node.label)) {
      const field = (name: string) => node.children.find(child => child.type === 'leaf'
        && (child.decoderDescription || child.description || '').includes(`Wireshark: http2.header.${name};`));
      const name = field('name'), value = field('value');
      if (name?.type === 'leaf' && value?.type === 'leaf') return [{ ...node, type: 'leaf' as const,
        displayLabel: String(name.value), valueType: value.valueType, value: value.value, displayValue: String(value.value) }];
    }
    if (node.type === 'leaf') {
      if (node.label === 'nr-rrc' && node.value === 'NR Radio Resource Control (RRC) protocol') return [];
      if (/^nr-rrc\.(?:message|c1)$/.test(node.label)
        && nodes.some(sibling => sibling.type === 'container' && sibling.label === `${node.label}_tree`)) return [];
      const colon = node.label.indexOf(':');
      // Keep the decoded enum label (v128), rather than showing only its index (2).
      const decodedValue = colon > 0 ? node.label.slice(colon + 1).trim() : '';
      return [{ ...node, displayLabel: (node.displayLabel || capturedIeReadingLabel(node).replace(/^([A-Za-z][A-Za-z0-9 _-]*):\s.*$/, '$1')).replace(/^nr-rrc\./, '').replace(/_/g, '-'),
        ...(decodedValue && node.valueType !== 'hex' ? { displayValue: decodedValue } : {}) }];
    }
    const payload = /^ProtocolIE-Field$/i.test(node.label)
      ? node.children.filter(child => !/^(?:id|criticality)\s*:/i.test(child.label))
      : node.children;
    let children = project(payload, node.label);
    if (wrapper.test(node.label)) return children;
    const displayLabel = capturedIeReadingLabel(node).replace(/^nr-rrc\./, '').replace(/_(?:element|tree)$/, '').replace(/_/g, '-');
    const names = new Set(capturedIeNameVariants(node.label));
    while (children.length === 1 && children[0].type === 'container'
      && !children[0].truthFacts
      && capturedIeNameVariants(children[0].label).some(name => names.has(name))) {
      children = children[0].children;
    }
    // A scalar IE's ASN.1 envelope is not an extra level in the reading tree.
    if (isProtocolIeEntry(node.label) && children.length === 1 && children[0].type === 'leaf') {
      const scalar = children[0];
      return [{ ...node, type: 'leaf' as const, displayLabel, value: scalar.value,
        valueType: scalar.valueType, displayValue: scalar.displayValue,
        description: node.description || scalar.description,
        descriptionSource: node.description ? node.descriptionSource : scalar.descriptionSource,
        truthReference: node.truthReference || scalar.truthReference,
        ieDefinitionReference: node.ieDefinitionReference || scalar.ieDefinitionReference,
        ieDefinitionReferences: node.ieDefinitionReferences || scalar.ieDefinitionReferences,
        truthEvidence: node.truthEvidence || scalar.truthEvidence,
        paramOrigin: node.paramOrigin || scalar.paramOrigin }];
    }
    const isJsonPayload = /^JSON payload$/i.test(node.label);
    const isNfInstanceList = /^nfInstances$/i.test(node.label);
    const isNfInstanceEntry = /^nfInstances$/i.test(parentLabel) && /^\d+$/.test(node.label);
    // Keep the selected NF identity visible through the discovery result array.
    return [{ ...node, displayLabel, children,
      isExpanded: isJsonPayload || isNfInstanceList || isNfInstanceEntry || node.id.startsWith('layer-gtpu-payload-') }];
  });
  let reading = capturedIeReadingNodes(captured);
  let radioMessage = false;
  // The RLS envelope is simulator transport, not a radio-message IE. Its full
  // original tree remains available through the complete-decoder view.
  if (reading.length === 1 && reading[0].type === 'container'
    && reading[0].label === 'UERANSIM RLS / NR RRC decoded fields') {
    const radio = reading[0].children.find(node => node.type === 'container' && node.label === 'nr-rrc');
    if (radio?.type === 'container') { reading = radio.children; radioMessage = true; }
  }
  const projected = project(reading);
  return radioMessage ? projected.map(node => node.type === 'container' ? { ...node, isExpanded: true } : node) : projected;
}

/** Reveals the decoded protocol IE list while leaving each IE's internal decoder tree collapsed. */
export function expandCapturedIeListForPreview(captured: IENode[]): IENode[] {
  const expandPath = (nodes: IENode[]): IENode[] => nodes.map(node => {
    if (node.type !== 'container') return node;
    if (isProtocolIeList(node)) {
      return {
        ...node,
        isExpanded: true,
        children: node.children.map(child => child.type === 'container' ? { ...child, isExpanded: false } : child),
      };
    }
    if (!containsProtocolIeList(node.children)) return node;
    return { ...node, isExpanded: true, children: expandPath(node.children) };
  });

  return containsProtocolIeList(captured) ? expandPath(captured) : captured;
}

/** Finds missing definitions at actual protocol IE entries, skipping decoder framing nodes. */
export function findMissingCapturedIeTruthNodes(
  captured: IENode[],
  truth: IENode[],
  options: MissingIeTruthOptions = {},
): MissingIeTruthTarget[] {
  const truthByName = buildTruthIndex(truth);
  const targets: MissingIeTruthTarget[] = [];
  const readingIds = new Set<string>();
  const indexReading = (nodes: IENode[]) => nodes.forEach(node => {
    readingIds.add(node.id);
    if (node.type === 'container') indexReading(node.children);
  });
  indexReading(capturedIeReadingTree(captured));
  const withoutSkippedScopes = (node: IENode, nodeIds: string[]): IENode => node.type !== 'container' ? node : {
    ...node,
    children: node.children.flatMap(child => {
      const childIds = [...nodeIds, child.id];
      return options.skipNodePaths?.some(prefix => prefix.length === childIds.length
        && prefix.every((id, index) => childIds[index] === id)) ? [] : [withoutSkippedScopes(child, childIds)];
    }),
  };

  const visit = (nodes: IENode[], path: string[], nodeIds: string[], scope: IENode[] = truth) => {
    for (const node of nodes) {
      const nextPath = [...path, node.label];
      const nextNodeIds = [...nodeIds, node.id];
      if (options.skipNodePaths?.some(prefix =>
        prefix.length <= nextNodeIds.length && prefix.every((id, index) => nextNodeIds[index] === id),
      )) continue;
      // Rejected prepared content stays unavailable instead of entering the
      // legacy cache/generation fallback. Children still need their own content.
      if (node.truthFacts?.truth_contract_version === '1.1') {
        if (node.type === 'container') visit(node.children, nextPath, nextNodeIds, scope);
        continue;
      }
      if (!readingIds.has(node.id)) {
        if (node.type === 'container') visit(node.children, nextPath, nextNodeIds, scope);
        continue;
      }
      if (isJsonArrayPosition(node)) {
        if (node.type === 'container') visit(node.children, nextPath, nextNodeIds, scope);
        continue;
      }
      const scopedMatches = matchingTruthDefinitions(node, buildTruthIndex(scope, false));
      const matches = scopedMatches.size ? scopedMatches : matchingTruthDefinitions(node, truthByName);
      const definition = matches.size === 1 ? [...matches][0] : undefined;
      if (!definition || !hasMeaningfulIeTruth(definition.description)) {
        targets.push({ node: withoutSkippedScopes(node, nextNodeIds), path: nextPath, nodeIds: nextNodeIds, definition });
        continue;
      }
      if (node.type === 'container') visit(node.children, nextPath, nextNodeIds, definition?.type === 'container' ? definition.children : scope);
    }
  };
  visit(captured, options.pathPrefix || [], options.nodeIdPrefix || []);
  return targets;
}

/** Applies each nested protocol's definition only to its captured subtree. */
export function mergeCapturedIeTruthAtPaths(captured: IENode[], scopes: CapturedIeTruthScope[]): IENode[] {
  const scopeByPath = new Map(scopes.map(scope => [JSON.stringify(scope.nodeIds), scope]));
  const visit = (nodes: IENode[], parentIds: string[]): IENode[] => nodes.map(node => {
    const nodeIds = [...parentIds, node.id];
    const scope = scopeByPath.get(JSON.stringify(nodeIds));
    const nestedPaths = scope ? scopes.filter(other => other.nodeIds.length > nodeIds.length
      && nodeIds.every((id, index) => other.nodeIds[index] === id)).map(other => other.nodeIds.slice(parentIds.length)) : [];
    const annotated = scope ? mergeCapturedIeTreeWithTruth([node], scope.truth, scope.primaryRef, nestedPaths)[0] : node;
    if (annotated.type !== 'container') return annotated;
    const children = visit(annotated.children, nodeIds);
    return children.every((child, index) => child === annotated.children[index]) ? annotated : { ...annotated, children };
  });
  return visit(captured, []);
}

/** Removes packet values and decoder prose before sending a captured tree to Codex. */
export function capturedIeTreeForTruth(node: IENode): Record<string, unknown> {
  if (node.type === 'container') {
    return {
      id: node.id,
      label: capturedIeTruthLabel(node.label),
      type: node.type,
      ...(isJsonArrayPosition(node) ? { arrayIndex: node.arrayIndex } : {}),
      children: node.children.map(capturedIeTreeForTruth),
    };
  }
  return {
    id: node.id,
    label: capturedIeTruthLabel(node.label),
    type: node.type,
    valueType: node.valueType,
    ...(isJsonArrayPosition(node) ? { arrayIndex: node.arrayIndex } : {}),
  };
}

/** Keeps generated descriptions attached to their captured nodes in the same IE tree. */
export function applyCapturedIeTruth(captured: IENode[], truths: CapturedIeTruth[]): IENode[] {
  const fieldsByPath = new Map<string, { description: string; evidence: IETruthEvidence }>();
  for (const truth of truths) {
    for (const field of truth.fields) {
      const description = stripUnboundTruthReferences(field.description);
      if (!description) continue;
      const key = JSON.stringify(field.nodeIds);
      const source = field.evidence;
      const sourceHasSemanticText = source?.sourceHasSemanticText === true;
      const hasDirectSupport = source?.status === 'available'
        && source.semanticReviewStatus === 'reviewed'
        && sourceHasSemanticText
        && source.scope === 'ie_definition'
        && Boolean(source.reference?.trim())
        && Boolean(source.sourceFile?.trim())
        && /^[a-f0-9]{64}$/i.test(source.sourceSha256 || '');
      const basis = field.basis === 'normative_source'
        ? hasDirectSupport ? 'normative_source' : 'protocol_knowledge'
        : field.basis;
      const evidence: IETruthEvidence = {
        basis,
        confidence: basis === 'normative_source' ? field.confidence : 'low',
        status: source?.status || 'unavailable',
        sourceHasSemanticText,
        ...(source?.semanticReviewStatus ? { semanticReviewStatus: source.semanticReviewStatus } : {}),
        ...(source?.scope ? { scope: source.scope } : {}),
        ...(basis === 'normative_source' && hasDirectSupport ? { reference: source.reference } : {}),
        ...(basis === 'normative_source' && hasDirectSupport && source.documentVersion ? { documentVersion: source.documentVersion } : {}),
        ...(basis === 'normative_source' && hasDirectSupport && source.sourceFile ? { sourceFile: source.sourceFile } : {}),
        ...(basis === 'normative_source' && hasDirectSupport && source.sourceSha256 ? { sourceSha256: source.sourceSha256 } : {}),
      };
      fieldsByPath.set(key, { description, evidence });
    }
  }

  const annotate = (nodes: IENode[], parentIds: string[] = []): IENode[] => nodes.map(node => {
    const nodeIds = [...parentIds, node.id];
    const generatedTruth = fieldsByPath.get(JSON.stringify(nodeIds));
    const structuralTruth = isJsonArrayPosition(node) ? jsonArrayPositionTruth(node.arrayIndex) : undefined;
    const appliedTruth = structuralTruth || generatedTruth;
    const generatedTruthDescription = appliedTruth?.description;
    const children = node.type === 'container' ? annotate(node.children, nodeIds) : undefined;
    const { decoderDescription, truthDescription } = separateDescriptions(node);
    const cleanExistingTruth = truthDescription ? stripUnboundTruthReferences(truthDescription) : undefined;
    const nextTruthDescription = structuralTruth
      ? structuralTruth.description
      : generatedTruthDescription
      ? appendDescription(removeWeakIeTruthSummary(cleanExistingTruth), generatedTruthDescription)
      : cleanExistingTruth;
    if (!generatedTruthDescription && !children && decoderDescription === node.decoderDescription && nextTruthDescription === node.description) return node;
    return {
      ...node,
      description: nextTruthDescription,
      descriptionSource: nextTruthDescription ? 'truth' : undefined,
      ...(appliedTruth ? { truthEvidence: appliedTruth.evidence } : {}),
      ...(decoderDescription ? { decoderDescription } : {}),
      ...(node.type === 'container' ? { children } : {}),
    } as IENode;
  });

  return annotate(captured);
}

/** Adds standard IE metadata to matching captured nodes without changing packet structure or values. */
export function mergeCapturedIeTreeWithTruth(
  captured: IENode[],
  truth: IENode[],
  primaryRef?: PrimaryRef,
  skipNodePaths: string[][] = [],
): IENode[] {
  const truthByName = buildTruthIndex(truth);

  const annotate = (nodes: IENode[], scope: IENode[] = truth, parentIds: string[] = []): IENode[] => nodes.map(node => {
    const nodeIds = [...parentIds, node.id];
    if (skipNodePaths.some(prefix => prefix.length === nodeIds.length && prefix.every((id, index) => nodeIds[index] === id))) return node;
    const scopedMatches = matchingTruthDefinitions(node, buildTruthIndex(scope, false));
    const matches = scopedMatches.size ? scopedMatches : matchingTruthDefinitions(node, truthByName);
    const definition = matches.size === 1 ? [...matches][0] : undefined;
    const children = node.type === 'container' ? annotate(node.children, definition?.type === 'container' ? definition.children : scope, nodeIds) : undefined;
    const { decoderDescription, truthDescription } = separateDescriptions(node);
    const existingTruth = removeWeakIeTruthSummary(stripUnboundTruthReferences(truthDescription || ''));
    const cleanDefinition = stripUnboundTruthReferences(definition?.description || '');
    const definitionTruth = hasMeaningfulIeTruth(cleanDefinition)
      ? cleanDefinition
      : removeWeakIeTruthSummary(cleanDefinition);
    const nextTruthDescription = definitionTruth
      ? appendDescription(existingTruth, definitionTruth)
      : existingTruth;
    const displayLabel = isProtocolIeEntry(node.label) && definition?.label ? definition.label : node.displayLabel;
    if (!definition && !children && decoderDescription === node.decoderDescription && nextTruthDescription === node.description && displayLabel === node.displayLabel) return node;
    return {
      ...node,
      ...(definition?.mandatory ? { mandatory: true } : {}),
      ...(definition?.ieDefinitionReference ? { ieDefinitionReference: definition.ieDefinitionReference } : {}),
      ...(definition?.ieDefinitionReferences ? { ieDefinitionReferences: definition.ieDefinitionReferences } : {}),
      ...(definition && primaryRef ? { truthReference: primaryRef } : {}),
      displayLabel,
      ...(definition?.paramOrigin ? { paramOrigin: definition.paramOrigin } : {}),
      ...(definition?.configChain ? { configChain: definition.configChain } : {}),
      description: nextTruthDescription,
      descriptionSource: nextTruthDescription ? 'truth' : undefined,
      ...(decoderDescription ? { decoderDescription } : {}),
      ...(node.type === 'container' ? { children } : {}),
    } as IENode;
  });

  return annotate(captured);
}

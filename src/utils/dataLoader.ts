import { MessageStep, IENode, IELeaf, IEContainer, PrimaryRef } from '../types/ie';
import type { MessageKey } from '../types/ai';
import { formatExamplePlaceholder } from './iePlaceholder';
import { parseIETruthFacts, parseMessageTruthFacts } from './parseTruthFacts';

let cachedLibraryIndex: MessageStep[] | null = null;
let inflightIndexPromise: Promise<MessageStep[]> | null = null;
let cacheGeneration = 0;

const DETAIL_CACHE_MAX = 200;
const detailCache = new Map<string, MessageStep>();
const inflightDetailPromises = new Map<string, Promise<MessageStep>>();

const PREFETCH_CONCURRENCY = 2;
const PREFETCH_MAX_QUEUE = 40;
let prefetchActiveCount = 0;
let prefetchScheduled = false;
const prefetchQueue: string[] = [];
const prefetchQueuedIds = new Set<string>();

type JsonIeNode = {
    id?: string;
    name?: string;
    ie_name?: string;
    presence?: string;
    presence_condition?: string;
    condition?: string;
    occurs?: string;
    description?: string;
    truth_facts?: unknown;
    doc?: { summary_en?: string };
    children?: JsonIeNode[];
    isList?: boolean;
    val_default?: string | number | boolean;
    valDefault?: string | number | boolean;
    editable?: boolean;
    $ref?: string;
    type_ref_raw?: string;
    group_instance?: number;
    instance?: number;
    param_origin?: unknown;
    config_chain?: { lt_gui?: string; dallas_config?: string; runtime_field?: string };
};

type JsonIeDictEntry = {
    anchor?: string;
    name?: string;
    type?: string;
    editable?: boolean;
    constraints?: unknown;
    explain?: unknown;
    format?: unknown;
    len?: unknown;
    enum?: unknown;
    enum_doc?: unknown;
    default?: unknown;
    example?: unknown;
    doc?: unknown;
};

type JsonIeConstraints = {
    [key: string]: unknown;
    format?: unknown;
    len?: unknown;
    enum?: unknown;
    enum_doc?: unknown;
    default?: unknown;
    example?: unknown;
};

const HTTP_SBI_PROTOCOLS = new Set(['HTTP/SBI', 'HTTP-SBI']);

export type ParamOriginDisplayContext = {
    protocol?: unknown;
};

type IeParseContext = ParamOriginDisplayContext & {
    primaryRef?: PrimaryRef;
};

const parseIeAliases = (ie: JsonIeNode, meta?: JsonIeDictEntry): string[] => {
    const aliases = [ie.type_ref_raw, meta?.type]
        .flatMap(value => typeof value === 'string' ? value.split(',') : [])
        .map(value => value.trim())
        .filter(Boolean);
    return [...new Set(aliases)];
};

const isClauseNumber = (value?: string) => Boolean(value && /^\d+(?:\.\d+)+(?:[a-z])?$/i.test(value.trim()));
const parseDefinitionType = (ie: JsonIeNode, meta?: JsonIeDictEntry): string | undefined =>
    [meta?.type, ie.type_ref_raw].find(value => typeof value === 'string' && value.trim() && !isClauseNumber(value));

const definitionSection = (primaryRef: PrimaryRef, section: string): PrimaryRef => ({
    ts: primaryRef.ts, version: primaryRef.version, document_version: primaryRef.document_version,
    version_kind: primaryRef.version_kind, release: primaryRef.release, source_release: primaryRef.source_release,
    source_file: primaryRef.source_file, source_sha256: primaryRef.source_sha256, section,
});

const parseIeDefinitionReference = (label: string, primaryRef?: PrimaryRef): PrimaryRef | undefined => {
    if (!primaryRef?.ts) return undefined;
    const section = label.match(/\bSee\s+(\d+(?:\.\d+)+(?:[A-Za-z])?)\s*\)?\s*$/i)?.[1];
    return section ? definitionSection(primaryRef, section) : undefined;
};

const parseIeDefinitionReferences = (
    label: string,
    parentLabelPath: string,
    protocol: unknown,
    meta?: JsonIeDictEntry,
    primaryRef?: PrimaryRef,
    typeRef?: string,
): PrimaryRef[] => {
    const explain = meta?.explain && typeof meta.explain === 'object' && !Array.isArray(meta.explain)
        ? meta.explain as { origin?: unknown }
        : undefined;
    const origin = typeof explain?.origin === 'string' ? explain.origin : '';
    const documents = [...origin.matchAll(/\b(RFC\s*\d+|TS\s*\d+\.\d+)\b/gi)];
    const references: PrimaryRef[] = [];

    // A bare "TS section" is relative to the message's documented standard.
    if (primaryRef?.ts) {
        if (isClauseNumber(typeRef)) references.push(definitionSection(primaryRef, typeRef!.trim()));
        const relative = origin.match(/\bTS\s+(?:section|clause)\s+(\d+(?:\.\d+)+(?:[a-z])?)/i);
        if (relative && relative[1] !== (primaryRef.section || primaryRef.clause)?.split('#')[0]) {
            references.push(definitionSection(primaryRef, relative[1]));
        }
        const see = label.match(/\bSee\s+([\d.a-z\s,]+(?:and\s+[\d.a-z\s,]+)?)\)/i)?.[1];
        for (const section of see?.match(/\d+(?:\.\d+)+(?:[a-z])?/gi) || []) {
            references.push(definitionSection(primaryRef, section));
        }
    }

    documents.forEach((document, index) => {
        const name = document[1].replace(/\s+/g, ' ').trim();
        const normalizedName = name.replace(/\s/g, '').toUpperCase();
        const end = documents[index + 1]?.index ?? origin.length;
        const citation = origin.slice((document.index || 0) + document[0].length, end);
        const marker = citation.indexOf('\u00a7');
        if (marker < 0) return;

        const sections = citation.slice(marker + 1).match(/\b\d+(?:\.\d+)*(?:[A-Za-z])?\b/g) || [];
        for (const section of sections) {
            if (normalizedName.startsWith('RFC')) {
                references.push({ ts: name, section });
            } else if (normalizedName.startsWith('TS')) {
                const ts = normalizedName.slice(2);
                references.push({
                    ts,
                    ...(ts === '24.229' ? { version: '17.9.0', version_kind: '3gpp_document' } : {}),
                    section,
                });
            }
        }
    });

    if (String(protocol || '').toUpperCase() === 'SIP'
        && /P-Access-Network-Info/i.test(`${parentLabelPath}/${label}`)) {
        references.push({ ts: '24.229', version: '17.9.0', version_kind: '3gpp_document', section: '7.2A.4.3' });
    }

    const unique = new Map<string, PrimaryRef>();
    for (const reference of references) {
        const key = `${reference.ts}|${reference.version || ''}|${reference.section || ''}`;
        unique.set(key, reference);
    }
    return [...unique.values()];
};

// This sentence shape is mechanically generated for HTTP/SBI fields and
// asserts an unproved actor/production mechanism. It must not be rendered.
const GENERATED_HTTP_SBI_PARAM_ORIGIN_RE =
    /^Provided by (?<sender>[^\r\n]+?) according to TS (?<ts>\d{2}\.\d{3}) \u00a7(?<section>[^\r\n]+?) field (?<fieldName>[^\r\n]+?)\.$/;

export const isGeneratedHttpSbiParamOrigin = (
    value: unknown,
    context: ParamOriginDisplayContext = {},
): value is string => {
    if (!HTTP_SBI_PROTOCOLS.has(String(context.protocol || '')) || typeof value !== 'string') return false;
    const match = GENERATED_HTTP_SBI_PARAM_ORIGIN_RE.exec(value);
    if (!match?.groups) return false;
    const { sender, ts, section, fieldName } = match.groups;
    return Boolean(
        sender &&
            ts &&
            section &&
            fieldName &&
            sender === sender.trim() &&
            section === section.trim() &&
            fieldName === fieldName.trim() &&
            !/\s{2,}/.test(sender) &&
            !sender.includes(' according to TS ') &&
            !section.includes(' \u00a7') &&
            !section.includes(' field '),
    );
};

export const sanitizeParamOriginForDisplay = (
    value: unknown,
    context: ParamOriginDisplayContext = {},
): string | undefined => {
    if (typeof value !== 'string') return undefined;
    return isGeneratedHttpSbiParamOrigin(value, context) ? undefined : value;
};

type JsonIeExplain = {
    owner_ne?: unknown;
    why?: unknown;
    confidence?: unknown;
    origin?: unknown;
};

const asString = (value: unknown): string | undefined => {
    if (value === undefined || value === null) return undefined;
    if (typeof value === 'string') return value;
    if (typeof value === 'number' || typeof value === 'boolean') return String(value);
    return undefined;
};

const normalizeConstraints = (entry: JsonIeDictEntry): JsonIeConstraints => {
    const raw = entry.constraints;
    const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as JsonIeConstraints) : {};
    return {
        ...obj,
        format: obj.format ?? entry.format,
        len: obj.len ?? entry.len,
        enum: obj.enum ?? entry.enum,
        enum_doc: obj.enum_doc ?? entry.enum_doc,
        default: obj.default ?? entry.default,
        example: obj.example ?? entry.example,
    };
};

const normalizeExplain = (entry: JsonIeDictEntry): JsonIeExplain | undefined => {
    const raw = entry.explain;
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        return raw as JsonIeExplain;
    }
    return undefined;
};

const normalizeDocSummary = (doc: unknown): string | undefined => {
    if (!doc) return undefined;
    if (typeof doc === 'string') return doc;
    if (typeof doc === 'object' && !Array.isArray(doc)) {
        const obj = doc as { summary_en?: unknown; summary?: unknown; doc?: unknown };
        return asString(obj.summary_en) || asString(obj.summary) || normalizeDocSummary(obj.doc);
    }
    return undefined;
};

const extractOwnerNeLegacy = (doc: unknown): string | undefined => {
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return undefined;
    const details = asString((doc as { details_md?: unknown }).details_md);
    if (!details) return undefined;
    const match = details.match(/^\s*Owner NE:\s*([^\r\n]+)\s*$/im);
    const value = match?.[1]?.trim();
    return value && value.length ? value : undefined;
};

const buildExplainHints = (entry: JsonIeDictEntry): string[] => {
    const explain = normalizeExplain(entry);
    const doc = entry.doc;

    const owner = asString(explain?.owner_ne) || extractOwnerNeLegacy(doc);
    const confidence = asString(explain?.confidence);
    const origin = asString(explain?.origin);
    const why = asString(explain?.why);

    const out: string[] = [];
    if (owner) out.push(`Owner NE: ${owner}${confidence ? ` (${confidence})` : ''}`);
    if (origin) out.push(`Origin: ${origin}`);
    if (why) out.push(`Why: ${why}`);
    return out;
};

const normalizeLenHint = (len: unknown): string | undefined => {
    if (len === undefined || len === null) return undefined;
    if (typeof len === 'number') return String(len);
    if (typeof len === 'string') return len.trim() || undefined;
    return undefined;
};

const normalizeEnumOptions = (entry: JsonIeDictEntry): { label: string; value: string | number }[] | undefined => {
    const constraints = normalizeConstraints(entry);
    const rawEnum = constraints.enum;
    if (!Array.isArray(rawEnum) || rawEnum.length === 0) return undefined;

    const enumDoc = Array.isArray(constraints.enum_doc) ? (constraints.enum_doc as unknown[]) : null;
    return rawEnum.map((rawValue, idx) => {
        const value =
            typeof rawValue === 'number'
                ? rawValue
                : typeof rawValue === 'string' && rawValue.trim().length > 0
                  ? rawValue
                  : String(rawValue ?? '');
        const labelCandidate = enumDoc && idx < enumDoc.length ? asString(enumDoc[idx]) : undefined;
        const label = labelCandidate && labelCandidate.trim().length > 0 ? labelCandidate : String(value);
        return { label, value };
    });
};

const inferValueType = (entry: JsonIeDictEntry, defaultValue: unknown): IELeaf['valueType'] => {
    const constraints = normalizeConstraints(entry);
    if (Array.isArray(constraints.enum) && constraints.enum.length) return 'enum';
    if (typeof defaultValue === 'boolean') return 'boolean';

    const format = asString(constraints.format)?.toLowerCase() || '';
    if (format.includes('bool')) return 'boolean';
    if (format.includes('hex') || format.includes('octet') || format.includes('octets')) return 'hex';
    if (format.includes('uint') || format.includes('int') || format.includes('unsigned') || format.includes('integer')) return 'number';

    if (typeof defaultValue === 'number') return 'number';
    if (typeof defaultValue === 'string' && defaultValue.trim().startsWith('0x')) return 'hex';
    return 'text';
};

const buildConstraintHint = (entry: JsonIeDictEntry): string | undefined => {
    const constraints = normalizeConstraints(entry);
    const parts: string[] = [];
    const fmt = asString(constraints.format);
    const len = normalizeLenHint(constraints.len);
    if (fmt) parts.push(`format=${fmt}`);
    if (len) parts.push(`len=${len}`);
    if (Array.isArray(constraints.enum)) parts.push(`enum=${constraints.enum.length}`);
    for (const key of ['minimum', 'maximum', 'minLength', 'maxLength', 'pattern', 'minItems', 'maxItems']) {
        const value = constraints[key];
        if (typeof value === 'number' || typeof value === 'string') parts.push(`${key}=${value}`);
    }
    return parts.length ? `(${parts.join(', ')})` : undefined;
};

// Helper to map JSONL IE to IENode
const mapJsonIEToIENode = (
    ie: JsonIeNode,
    ieDict: Record<string, JsonIeDictEntry>,
    indexInParent: number,
    parentPathKey: string,
    paramOriginContext: IeParseContext = {},
    parentLabelPath = '',
): IENode => {
    const children = Array.isArray(ie.children) ? ie.children : [];
    const isContainer = children.length > 0;
    const mandatory = ie.presence === 'M';
    const label = ie.name || ie.ie_name || 'Unknown IE';
    const anchor = typeof ie.$ref === 'string' ? ie.$ref : undefined;
    const meta = anchor ? ieDict[anchor] : undefined;
    const metaDoc = meta ? normalizeDocSummary(meta.doc) : undefined;
    const metaHint = meta ? buildConstraintHint(meta) : undefined;
    const explainHints = meta ? buildExplainHints(meta) : [];
    const truthAliases = parseIeAliases(ie, meta);
    const ieDefinitionReference = parseIeDefinitionReference(label, paramOriginContext.primaryRef);
    const ieDefinitionReferences = parseIeDefinitionReferences(label, parentLabelPath, paramOriginContext.protocol, meta, paramOriginContext.primaryRef, ie.type_ref_raw);
    const truthFacts = parseIETruthFacts(ie.truth_facts);

    const instanceTag =
        typeof ie.instance === 'number'
            ? `i${ie.instance}`
            : typeof ie.group_instance === 'number'
              ? `g${ie.group_instance}`
              : `n${indexInParent}`;
    const stableKey = `${parentPathKey}${anchor || label}-${instanceTag}`;
    
    const base = {
        id: ie.id || stableKey || Math.random().toString(36).substr(2, 9),
        label,
        ...(truthAliases.length ? { truthAliases } : {}),
        ...(ieDefinitionReference ? { ieDefinitionReference } : {}),
        ...(ieDefinitionReferences.length ? { ieDefinitionReferences } : {}),
        ...(truthFacts ? { truthFacts } : {}),
        mandatory: mandatory,
        presence: ie.presence,
        presenceCondition: ie.presence_condition || ie.condition,
        definitionOrder: indexInParent,
        definitionType: parseDefinitionType(ie, meta),
        occurs: ie.occurs,
        paramOrigin: sanitizeParamOriginForDisplay(ie.param_origin, paramOriginContext),
        configChain:
            ie.config_chain && ie.config_chain.lt_gui
                ? (ie.config_chain as { lt_gui: string; dallas_config: string; runtime_field: string })
                : undefined,
        description: (() => {
            const summary = ie.description || ie.doc?.summary_en || metaDoc;
            const hintParts = [metaHint, ...explainHints].filter(Boolean) as string[];
            const tail = hintParts.length ? `\n${hintParts.join('\n')}` : '';
            if (!summary && !tail.trim()) return undefined;
            return summary ? `${summary}${tail}` : tail.trim();
        })(),
    };

    if (isContainer) {
        return {
            ...base,
            type: 'container',
            children: children.map((child, idx) =>
                mapJsonIEToIENode(child, ieDict, idx, `${stableKey}>`, paramOriginContext,
                    parentLabelPath ? `${parentLabelPath}/${label}` : label),
            ),
            isList: ie.isList || false, // Assuming isList property might exist
            isExpanded: false
      } as IEContainer;
      } else {
          const metaConstraints = meta ? normalizeConstraints(meta) : {};
          const rawDefault =
              ie.val_default ??
              ie.valDefault ??
              (metaConstraints ? metaConstraints.default : undefined) ??
              (meta ? meta.default : undefined);
          const defaultValue = rawDefault ?? '';
          const placeholder =
              rawDefault === undefined || rawDefault === null || (typeof rawDefault === 'string' && rawDefault.trim() === '')
                  ? formatExamplePlaceholder(metaConstraints ? metaConstraints.example : undefined)
                  : undefined;
          const valueType = meta ? inferValueType(meta, defaultValue) : 'text';
          const options = meta ? normalizeEnumOptions(meta) : undefined;
          return {
              ...base,
              type: 'leaf',
              valueType,
              value: defaultValue as string | number | boolean,
              displayValue: defaultValue === undefined || defaultValue === null ? undefined : String(defaultValue),
              ...(placeholder ? { placeholder } : {}),
              ...(options ? { options } : {}),
              isReadOnly: ie.editable === false || meta?.editable === false,
              } as IELeaf;
      }
  };

const yieldToMainThread = async (): Promise<void> => {
    if (typeof window === 'undefined') {
        await Promise.resolve();
        return;
    }
    const ric: unknown = (window as unknown as { requestIdleCallback?: unknown }).requestIdleCallback;
    if (typeof ric === 'function') {
        await new Promise<void>((resolve) => {
            (ric as (cb: () => void, opts?: { timeout?: number }) => number)(() => resolve(), { timeout: 50 });
        });
        return;
    }
    await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
};

const parseIeTreeChunked = async (
    rawIeTree: unknown,
    ieDict: Record<string, JsonIeDictEntry>,
    paramOriginContext: IeParseContext = {},
    opts?: { yieldEvery?: number },
): Promise<{ mandatoryIEs: IENode[]; optionalIEs: IENode[] }> => {
    const tree = Array.isArray(rawIeTree) ? (rawIeTree as JsonIeNode[]) : [];
    if (!tree.length) return { mandatoryIEs: [], optionalIEs: [] };

    const yieldEvery = Math.max(50, Math.floor(opts?.yieldEvery ?? 400));
    let processed = 0;

    type Frame =
        | {
              kind: 'enter';
              node: JsonIeNode;
              indexInParent: number;
              parentPathKey: string;
              parentLabelPath: string;
              parentChildren: IENode[] | null;
          }
        | {
              kind: 'exit';
              node: JsonIeNode;
              indexInParent: number;
              parentPathKey: string;
              parentLabelPath: string;
              parentChildren: IENode[] | null;
              stableKey: string;
              base: Omit<IELeaf, 'type' | 'value' | 'valueType'>;
              childrenOut: IENode[];
          };

    const results: IENode[] = [];
    const stack: Frame[] = [];

    for (let i = tree.length - 1; i >= 0; i -= 1) {
        stack.push({ kind: 'enter', node: tree[i], indexInParent: i, parentPathKey: 'root>', parentLabelPath: '', parentChildren: results });
    }

    while (stack.length) {
        const frame = stack.pop() as Frame;
        if (frame.kind === 'exit') {
            const children = frame.childrenOut;
            const container: IEContainer = {
                ...(frame.base as IEContainer),
                type: 'container',
                children,
                isList: Boolean(frame.node.isList),
                isExpanded: false,
            };
            (frame.parentChildren || results).push(container);
            processed += 1;
        } else {
            const ie = frame.node;
            const children = Array.isArray(ie.children) ? (ie.children as JsonIeNode[]) : [];
            const isContainer = children.length > 0;
            const mandatory = ie.presence === 'M';
            const label = ie.name || ie.ie_name || 'Unknown IE';
            const anchor = typeof ie.$ref === 'string' ? ie.$ref : undefined;
            const meta = anchor ? ieDict[anchor] : undefined;
            const metaDoc = meta ? normalizeDocSummary(meta.doc) : undefined;
            const metaHint = meta ? buildConstraintHint(meta) : undefined;
            const explainHints = meta ? buildExplainHints(meta) : [];
            const truthAliases = parseIeAliases(ie, meta);
            const ieDefinitionReference = parseIeDefinitionReference(label, paramOriginContext.primaryRef);
            const ieDefinitionReferences = parseIeDefinitionReferences(label, frame.parentLabelPath, paramOriginContext.protocol, meta, paramOriginContext.primaryRef, ie.type_ref_raw);
            const truthFacts = parseIETruthFacts(ie.truth_facts);

            const instanceTag =
                typeof ie.instance === 'number'
                    ? `i${ie.instance}`
                    : typeof ie.group_instance === 'number'
                      ? `g${ie.group_instance}`
                      : `n${frame.indexInParent}`;
            const stableKey = `${frame.parentPathKey}${anchor || label}-${instanceTag}`;
            const base: Omit<IELeaf, 'type' | 'value' | 'valueType'> = {
                id: ie.id || stableKey || Math.random().toString(36).substr(2, 9),
                label,
                ...(truthAliases.length ? { truthAliases } : {}),
                ...(ieDefinitionReference ? { ieDefinitionReference } : {}),
                ...(ieDefinitionReferences.length ? { ieDefinitionReferences } : {}),
                ...(truthFacts ? { truthFacts } : {}),
                mandatory: mandatory,
                presence: ie.presence,
                presenceCondition: ie.presence_condition || ie.condition,
                definitionOrder: frame.indexInParent,
                definitionType: parseDefinitionType(ie, meta),
                occurs: ie.occurs,
                description: (() => {
                    const summary = ie.description || ie.doc?.summary_en || metaDoc;
                    const hintParts = [metaHint, ...explainHints].filter(Boolean) as string[];
                    const tail = hintParts.length ? `\n${hintParts.join('\n')}` : '';
                    if (!summary && !tail.trim()) return undefined;
                    return summary ? `${summary}${tail}` : tail.trim();
                })(),
                paramOrigin: sanitizeParamOriginForDisplay(ie.param_origin, paramOriginContext),
                configChain: ie.config_chain && ie.config_chain.lt_gui ? ie.config_chain as { lt_gui: string; dallas_config: string; runtime_field: string } : undefined,
            };

            if (isContainer) {
                const childrenOut: IENode[] = [];
                stack.push({
                    kind: 'exit',
                    node: ie,
                    indexInParent: frame.indexInParent,
                    parentPathKey: frame.parentPathKey,
                    parentLabelPath: frame.parentLabelPath,
                    parentChildren: frame.parentChildren,
                    stableKey,
                    base,
                    childrenOut,
                });
                let queued = 0;
                for (let i = children.length - 1; i >= 0; i -= 1) {
                    stack.push({
                        kind: 'enter',
                        node: children[i],
                        indexInParent: i,
                        parentPathKey: `${stableKey}>`,
                        parentLabelPath: frame.parentLabelPath ? `${frame.parentLabelPath}/${label}` : label,
                        parentChildren: childrenOut,
                    });
                    queued += 1;
                    if (queued % yieldEvery === 0) {
                        await yieldToMainThread();
                    }
                }
              } else {
                  const metaConstraints = meta ? normalizeConstraints(meta) : {};
                  const rawDefault =
                      ie.val_default ??
                      ie.valDefault ??
                      (metaConstraints ? metaConstraints.default : undefined) ??
                      (meta ? meta.default : undefined);
                  const defaultValue = rawDefault ?? '';
                  const placeholder =
                      rawDefault === undefined ||
                      rawDefault === null ||
                      (typeof rawDefault === 'string' && rawDefault.trim() === '')
                          ? formatExamplePlaceholder(metaConstraints ? metaConstraints.example : undefined)
                          : undefined;
                  const valueType = meta ? inferValueType(meta, defaultValue) : 'text';
                  const options = meta ? normalizeEnumOptions(meta) : undefined;
                  const leaf: IELeaf = {
                      ...base,
                      type: 'leaf',
                      valueType,
                      value: defaultValue as string | number | boolean,
                      displayValue: defaultValue === undefined || defaultValue === null ? undefined : String(defaultValue),
                      ...(placeholder ? { placeholder } : {}),
                      ...(options ? { options } : {}),
                      isReadOnly: ie.editable === false || meta?.editable === false,
                  };
                  (frame.parentChildren || results).push(leaf);
                  processed += 1;
              }
        }

        if (processed > 0 && processed % yieldEvery === 0) {
            // Give the browser a chance to render/handle input between deep-tree expansions.
            await yieldToMainThread();
        }
    }

    const mandatoryIEs = results.filter((ie) => ie.mandatory);
    const optionalIEs = results.filter((ie) => !ie.mandatory);
    return { mandatoryIEs, optionalIEs };
};

const buildFallbackMessageKeyFromRecord = (record: Record<string, unknown>): MessageKey | undefined => {
    const getTrimmedString = (key: string): string | undefined => {
        const raw = record[key];
        if (typeof raw !== 'string') return undefined;
        const trimmed = raw.trim();
        return trimmed ? trimmed : undefined;
    };

    const family = getTrimmedString('family');
    const protocol = getTrimmedString('protocol');
    const message = getTrimmedString('message') || getTrimmedString('name');
    const type = getTrimmedString('type');
    const from = getTrimmedString('from');
    const to = getTrimmedString('to');
    const release = getTrimmedString('release');

    const base: Record<string, unknown> = { family, protocol, message, type, from, to, release };

    const interfaceName = getTrimmedString('interface');
    const operation = getTrimmedString('operation');
    if (interfaceName || operation) {
        base.interface = interfaceName;
        base.operation = operation;
    }

    const httpRaw = record.http;
    const http = httpRaw && typeof httpRaw === 'object' && !Array.isArray(httpRaw) ? (httpRaw as Record<string, unknown>) : undefined;
    if (http) {
        base.http = http;
        if (typeof http.method === 'string') base.http_method = http.method;
        if (typeof http.status === 'string' || typeof http.status === 'number') base.http_status = String(http.status);
        if (typeof http.uri_template === 'string') base.http_uri_template = http.uri_template;
    }

    const cleaned = Object.fromEntries(
        Object.entries(base).filter(([, v]) => v !== undefined && v !== null && String(v).trim() !== ''),
    );
    return Object.keys(cleaned).length ? (cleaned as MessageKey) : undefined;
};

const parseMessageRecord = (raw: unknown, index: number, opts: { includeIE: boolean }): MessageStep | null => {
    try {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
            return null;
        }
        const record = raw as Record<string, unknown>;
        const rawMessageKey =
            (record as { message_key?: unknown; messageKey?: unknown }).message_key ?? (record as { message_key?: unknown; messageKey?: unknown }).messageKey;
        const parsedMessageKey: MessageKey | undefined =
            rawMessageKey && typeof rawMessageKey === 'object' && !Array.isArray(rawMessageKey)
                ? (rawMessageKey as MessageKey)
                : typeof rawMessageKey === 'string' && rawMessageKey.trim().length > 0
                  ? ({ message: rawMessageKey } as MessageKey)
                  : buildFallbackMessageKeyFromRecord(record);
        const topLevelHttp = record.http && typeof record.http === 'object' && !Array.isArray(record.http)
            ? record.http as Record<string, unknown>
            : undefined;
        const keyHttp = parsedMessageKey && 'http' in parsedMessageKey
            && parsedMessageKey.http && typeof parsedMessageKey.http === 'object' && !Array.isArray(parsedMessageKey.http)
            ? parsedMessageKey.http as Record<string, unknown>
            : undefined;
        const messageKey: MessageKey | undefined = topLevelHttp
            ? { ...(parsedMessageKey || {}), http: { ...(keyHttp || {}), ...topLevelHttp } } as MessageKey
            : parsedMessageKey;
        const rawAliases = (record as { aliases?: unknown }).aliases;
        const aliases = Array.isArray(rawAliases)
            ? rawAliases.map((item) => (item === undefined || item === null ? '' : String(item))).filter((item) => item.trim().length > 0)
            : [];

        let mandatoryIEs: IENode[] = [];
        let optionalIEs: IENode[] = [];
        const includeIE = Boolean(opts.includeIE);
        if (includeIE) {
            const ieDictRaw =
                (record as { ie_dict?: unknown; ieDict?: unknown }).ie_dict ?? (record as { ie_dict?: unknown; ieDict?: unknown }).ieDict;
            const ieDict =
                ieDictRaw && typeof ieDictRaw === 'object' && !Array.isArray(ieDictRaw) ? (ieDictRaw as Record<string, JsonIeDictEntry>) : {};
            const rawIeTree = Array.isArray(record.ie_tree) ? record.ie_tree : Array.isArray(record.ieTree) ? record.ieTree : [];
            const primaryRef = ((record as { primary_ref?: unknown; primaryRef?: unknown }).primary_ref ??
                (record as { primaryRef?: unknown }).primaryRef) as PrimaryRef | undefined;
            const paramOriginContext = { protocol: record.protocol, primaryRef };
            const ies = rawIeTree.map((node: JsonIeNode, idx: number) =>
                mapJsonIEToIENode(node, ieDict, idx, 'root>', paramOriginContext),
            );
            mandatoryIEs = ies.filter((ie: IENode) => ie.mandatory);
            optionalIEs = ies.filter((ie: IENode) => !ie.mandatory);
        }

        const id = typeof record.id === 'string' && record.id.trim() ? record.id.trim() : `msg-${index}`;
        const protocol = typeof record.protocol === 'string' ? record.protocol : 'Unknown';
        const messageName =
            (typeof record.message === 'string' && record.message) ||
            (typeof record.name === 'string' && record.name) ||
            'Unknown Message';
        const fromValue = typeof record.from === 'string' ? record.from : 'Unknown';
        const toValue = typeof record.to === 'string' ? record.to : 'Unknown';
        const roleset = Array.isArray((record as { roleset?: unknown }).roleset) ? ((record as { roleset?: unknown }).roleset as unknown[]).map(String) : [];
        const from_role = typeof (record as { from_role?: unknown }).from_role === 'string' ? ((record as { from_role?: unknown }).from_role as string) : undefined;
        const to_role = typeof (record as { to_role?: unknown }).to_role === 'string' ? ((record as { to_role?: unknown }).to_role as string) : undefined;
        const docRaw = (record as { doc?: unknown }).doc;
        const messageFacts = parseMessageTruthFacts((record as { message_facts?: unknown }).message_facts);
        const doc = docRaw && typeof docRaw === 'object' && !Array.isArray(docRaw) ? (docRaw as Record<string, unknown>) : undefined;
        const docComment = doc ? (typeof doc.comment_md === 'string' ? doc.comment_md : undefined) : undefined;
        const docSummary = doc ? (typeof doc.summary_en === 'string' ? doc.summary_en : undefined) : undefined;
        const docSteps = doc ? (typeof doc.steps === 'string' ? doc.steps : undefined) : undefined;
        const docStatus = doc ? (typeof doc.status === 'string' ? doc.status : undefined) : undefined;
        const schema_version = (record as { schema_version?: unknown; schemaVersion?: unknown }).schema_version ??
            (record as { schema_version?: unknown; schemaVersion?: unknown }).schemaVersion;
        const proto_tags = (record as { proto_tags?: unknown; protoTags?: unknown }).proto_tags ??
            (record as { proto_tags?: unknown; protoTags?: unknown }).protoTags;
        const primary_ref_raw =
            (record as { primary_ref?: unknown; primaryRef?: unknown }).primary_ref ??
            (record as { primary_ref?: unknown; primaryRef?: unknown }).primaryRef;
        const primary_ref: PrimaryRef | undefined =
            primary_ref_raw && typeof primary_ref_raw === 'object' && !Array.isArray(primary_ref_raw)
                ? (primary_ref_raw as PrimaryRef)
                : undefined;
        const sourceRaw = (record as { source?: unknown }).source;
        const librarySource: MessageStep['librarySource'] =
            sourceRaw === 'core' || sourceRaw === 'ai' || sourceRaw === 'ai_stub' || sourceRaw === 'custom' ? sourceRaw : 'core';

        return {
            id,
            type: 'message',
            stepNumber: 0,
            protocol,
            messageName,
            direction: 'uplink',
            source: fromValue,
            target: toValue,
            messageKey,
            message_key: messageKey,
            aliases,
            roleset,
            from_role,
            to_role,
            mandatoryIEs,
            optionalIEs,
            isEnabled: true,
            comment: docComment || docSummary,
            summary: docSummary,
            description: docComment,
            steps: docSteps,
            librarySource,
            docStatus,
            schema_version: schema_version as string | number | undefined,
            proto_tags,
            primary_ref,
            ...(messageFacts?.message_id === id ? { messageFacts } : {}),
            doc,
            ieLoadState: includeIE ? 'ready' : 'unloaded',
        } as MessageStep;
    } catch (e) {
        console.error('Failed to parse message entry', index, e);
        return null;
    }
};

const parseMessageLibraryEntries = async (
    data: unknown[],
    opts: { includeIE: boolean; yieldEvery?: number },
): Promise<MessageStep[]> => {
    const messages: MessageStep[] = [];
    const yieldEvery = Math.max(100, Math.floor(opts.yieldEvery ?? 400));
    for (let index = 0; index < data.length; index += 1) {
        const msg = parseMessageRecord(data[index], index, opts);
        if (msg) {
            messages.push(msg);
        }
        if (index > 0 && index % yieldEvery === 0) {
            await yieldToMainThread();
        }
    }

    if (!messages.length) {
        throw new Error('The message library is empty or could not be parsed.');
    }
    return messages;
};

const fetchMessageLibraryIndex = async (): Promise<MessageStep[]> => {
    const response = await fetch('/api/messages/library/index?scope=truth');
    if (!response.ok) {
        throw new Error(`Failed to load the message library index (HTTP ${response.status}).`);
    }
    const data = await response.json();
    if (!Array.isArray(data)) {
        throw new Error('The message library index response is not an array.');
    }
    return await parseMessageLibraryEntries(data, { includeIE: false, yieldEvery: 500 });
};

const touchDetailCache = (messageId: string, value: MessageStep) => {
    const key = String(messageId || '').trim();
    if (!key) return;
    if (detailCache.has(key)) {
        detailCache.delete(key);
    }
    detailCache.set(key, value);
    while (detailCache.size > DETAIL_CACHE_MAX) {
        const oldest = detailCache.keys().next().value as string | undefined;
        if (!oldest) break;
        detailCache.delete(oldest);
    }
};

export const loadMessageLibraryIndex = async (): Promise<MessageStep[]> => {
    if (cachedLibraryIndex) {
        return cachedLibraryIndex;
    }
    if (!inflightIndexPromise) {
        inflightIndexPromise = fetchMessageLibraryIndex();
    }
    const generation = cacheGeneration;
    const promise = inflightIndexPromise;
    try {
        const result = await promise;
        if (generation !== cacheGeneration) throw new Error('Content session changed.');
        cachedLibraryIndex = result;
        return result;
    } finally {
        if (inflightIndexPromise === promise) inflightIndexPromise = null;
    }
};

export const loadMessageDetail = async (messageId: string): Promise<MessageStep> => {
    const mid = String(messageId || '').trim();
    if (!mid) {
        throw new Error('messageId is required');
    }
    const cached = detailCache.get(mid);
    if (cached) {
        touchDetailCache(mid, cached);
        return cached;
    }
    const inflight = inflightDetailPromises.get(mid);
    if (inflight) return inflight;
    const generation = cacheGeneration;
    const promise = (async () => {
        const response = await fetch(`/api/messages/library/detail?scope=truth&id=${encodeURIComponent(mid)}`);
        if (!response.ok) {
            throw new Error(`Failed to load message detail (HTTP ${response.status}).`);
        }
        const data: unknown = await response.json();
        const parsed = parseMessageRecord(data, 0, { includeIE: false });
        if (!parsed) {
            throw new Error('Invalid message detail payload.');
        }
        const record = data && typeof data === 'object' && !Array.isArray(data) ? (data as Record<string, unknown>) : null;
        const ieDictRaw = record ? (record as { ie_dict?: unknown; ieDict?: unknown }).ie_dict ?? (record as { ie_dict?: unknown; ieDict?: unknown }).ieDict : null;
        const ieDict =
            ieDictRaw && typeof ieDictRaw === 'object' && !Array.isArray(ieDictRaw) ? (ieDictRaw as Record<string, JsonIeDictEntry>) : {};
        const rawIeTree =
            record && Array.isArray((record as { ie_tree?: unknown }).ie_tree)
                ? (record as { ie_tree?: unknown }).ie_tree
                : record && Array.isArray((record as { ieTree?: unknown }).ieTree)
                  ? (record as { ieTree?: unknown }).ieTree
                  : [];
        const chunked = await parseIeTreeChunked(rawIeTree, ieDict, {
            protocol: record?.protocol,
            primaryRef: parsed.primary_ref,
        });
        parsed.mandatoryIEs = chunked.mandatoryIEs;
        parsed.optionalIEs = chunked.optionalIEs;
        parsed.ieLoadState = 'ready';
        if (generation !== cacheGeneration) throw new Error('Content session changed.');
        touchDetailCache(mid, parsed);
        return parsed;
    })();
    inflightDetailPromises.set(mid, promise);
    try {
        return await promise;
    } finally {
        if (inflightDetailPromises.get(mid) === promise) inflightDetailPromises.delete(mid);
    }
};

const schedulePrefetchPump = () => {
    if (prefetchScheduled) return;
    prefetchScheduled = true;
    const run = () => {
        prefetchScheduled = false;
        while (prefetchActiveCount < PREFETCH_CONCURRENCY && prefetchQueue.length) {
            const next = prefetchQueue.shift();
            if (!next) continue;
            prefetchQueuedIds.delete(next);
            if (detailCache.has(next) || inflightDetailPromises.has(next)) {
                continue;
            }
            prefetchActiveCount += 1;
            loadMessageDetail(next)
                .catch(() => {
                    // Prefetch is best-effort; UI paths will surface any real errors on demand.
                })
                .finally(() => {
                    prefetchActiveCount -= 1;
                    schedulePrefetchPump();
                });
        }
    };

    if (typeof window !== 'undefined') {
        const ric: unknown = (window as unknown as { requestIdleCallback?: unknown }).requestIdleCallback;
        if (typeof ric === 'function') {
            (ric as (cb: () => void, opts?: { timeout?: number }) => number)(run, { timeout: 200 });
            return;
        }
        window.setTimeout(run, 0);
        return;
    }

    setTimeout(run, 0);
};

export const prefetchMessageDetails = (
    messageIds: string[],
    opts?: { max?: number; priority?: 'low' | 'high' },
): void => {
    if (!Array.isArray(messageIds) || messageIds.length === 0) return;
    const max = Math.max(1, Math.min(PREFETCH_MAX_QUEUE, opts?.max ?? 8));
    const priority = opts?.priority === 'high' ? 'high' : 'low';
    const normalized: string[] = [];
    for (const raw of messageIds) {
        const mid = String(raw || '').trim();
        if (!mid) continue;
        if (detailCache.has(mid) || inflightDetailPromises.has(mid)) continue;
        if (prefetchQueuedIds.has(mid)) continue;
        normalized.push(mid);
        if (normalized.length >= max) break;
    }
    if (!normalized.length) return;

    for (const mid of normalized) {
        prefetchQueuedIds.add(mid);
        if (priority === 'high') {
            prefetchQueue.unshift(mid);
        } else {
            prefetchQueue.push(mid);
        }
    }
    while (prefetchQueue.length > PREFETCH_MAX_QUEUE) {
        const dropped = prefetchQueue.pop();
        if (!dropped) break;
        prefetchQueuedIds.delete(dropped);
    }
    schedulePrefetchPump();
};

export const loadPendingMessageQueue = async (token: string): Promise<MessageStep[]> => {
    const headers: Record<string, string> = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    const response = await fetch('/api/messages/pending', { headers });
    if (!response.ok) {
        throw new Error(`Failed to load the pending message queue (HTTP ${response.status}).`);
    }
    const data = await response.json();
    if (!Array.isArray(data)) {
        throw new Error('The pending message queue response is not an array.');
    }
    // Pending queue may be empty; return [] rather than throwing.
    try {
        return await parseMessageLibraryEntries(data, { includeIE: true, yieldEvery: 120 });
    } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (message.includes('empty')) return [];
        throw err;
    }
};

export const clearMessageLibraryCache = () => {
    cacheGeneration += 1;
    cachedLibraryIndex = null;
    inflightIndexPromise = null;
    detailCache.clear();
    inflightDetailPromises.clear();
    prefetchQueue.length = 0;
    prefetchQueuedIds.clear();
};

export type FlowPreviewPaneMode = 'workspace' | 'ai';

const buildFlowMessageHref = (id: string) => `flow://message?id=${encodeURIComponent(id)}`;
const buildFlowStepHref = (mode: FlowPreviewPaneMode, index: number) => `flow://step?mode=${mode}&index=${index}`;
const buildFlowOccurrenceHref = (id: string) => `flow://occurrence?id=${encodeURIComponent(id)}`;

export const linkifyFlowReferences = (
  text: string | undefined,
  options: {
    defaultMode: FlowPreviewPaneMode;
    knownMessageIds: Set<string>;
    stepReferenceIds?: Array<string | null | undefined>;
    messageReferenceIds?: Record<string, string>;
    bindMessageReferences?: boolean;
  },
): string => {
  if (!text) return '';
  const { defaultMode, knownMessageIds, stepReferenceIds, messageReferenceIds, bindMessageReferences } = options;
  // Protect Markdown links and code blocks. A code-formatted message identity
  // can become a reference, but arbitrary code examples must remain untouched.
  const protectedParts: string[] = [];
  let s = String(text).replace(/```[\s\S]*?```|`[^`\n]*`|\[[^\]\n]*\]\([^\n)]*\)/g, part => {
    const token = part.startsWith('`') && !part.startsWith('```') ? part.slice(1, -1) : '';
    const isMessageId = token && (knownMessageIds.has(token) || /^[A-Za-z0-9][A-Za-z0-9@.$/_:>-]*@Rel[\w.-]*$/.test(token));
    const occurrenceId = isMessageId ? messageReferenceIds?.[token] : undefined;
    const canLink = isMessageId && (!bindMessageReferences || Boolean(occurrenceId));
    const rendered = canLink
      ? `[${token}](${occurrenceId ? buildFlowOccurrenceHref(occurrenceId) : buildFlowMessageHref(token)})`
      : part;
    protectedParts.push(rendered);
    return `\u0000FLOWREF${protectedParts.length - 1}\u0000`;
  });

  const stepMentions: Array<{ regex: RegExp; getIndex: (match: RegExpMatchArray) => number }> = [
    { regex: /\b(?:step)\s*(\d{1,6})\b/gi, getIndex: (m) => Number(m[1]) },
    { regex: /#(\d{1,6})\b/g, getIndex: (m) => Number(m[1]) },
    { regex: /\u7b2c\s*(\d{1,6})\s*\u6b65/g, getIndex: (m) => Number(m[1]) }, // Chinese step reference
    { regex: /\u6b65\u9aa4\s*(\d{1,6})(?!\d)/g, getIndex: (m) => Number(m[1]) }, // Chinese step reference
  ];
  stepMentions.forEach(({ regex, getIndex }) => {
    s = s.replace(regex, (match, ...rest) => {
      const arr = [match, ...rest];
      const idx = getIndex(arr as unknown as RegExpMatchArray);
      if (!Number.isFinite(idx) || idx <= 0) return match;
      const occurrenceId = stepReferenceIds?.[idx - 1];
      if (stepReferenceIds && !occurrenceId) return match;
      return `[${match}](${occurrenceId ? buildFlowOccurrenceHref(occurrenceId) : buildFlowStepHref(defaultMode, idx)})`;
    });
  });

  const candidateTokenRegex =
    /(^|[^A-Za-z0-9_])([A-Za-z0-9](?:[A-Za-z0-9@.$/_:]|-(?!>))*(?:->[A-Za-z0-9][A-Za-z0-9@.$/_:-]*)?)(?=$|[^A-Za-z0-9_])/g;
  s = s.replace(candidateTokenRegex, (full, leading, tokenRaw) => {
    if (typeof tokenRaw !== 'string') return full;
    if (!tokenRaw.includes('.')) return full;
    if (tokenRaw.includes('://')) return full;
    if (tokenRaw.includes('.html')) return full;

    let token = tokenRaw;
    let suffix = '';
    while (token.length && /[)\].,;:]$/.test(token)) {
      suffix = token.slice(-1) + suffix;
      token = token.slice(0, -1);
    }
    if (!token || !token.includes('.')) return full;
    const isKnown = knownMessageIds.has(token);
    const isLikelyMessageKey = token.includes('@Rel') || token.includes('->');
    if (!isKnown && !isLikelyMessageKey) return full;
    const occurrenceId = messageReferenceIds?.[token];
    if (bindMessageReferences && !occurrenceId) return full;

    return `${leading}[${token}](${occurrenceId ? buildFlowOccurrenceHref(occurrenceId) : buildFlowMessageHref(token)})${suffix}`;
  });

  return s.replace(/\u0000FLOWREF(\d+)\u0000/g, (_match, index) => protectedParts[Number(index)]);
};

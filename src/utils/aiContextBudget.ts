export type AIContextBlockKey = 'focusSummary' | 'focusIE' | 'caseContext' | 'previewContext' | 'history';

type AIContextBlock = {
  key: AIContextBlockKey;
  text?: string;
  priority: number;
};

const CONTEXT_LABELS: Record<AIContextBlockKey, string> = {
  focusSummary: 'FOCUS_STEPS',
  focusIE: 'FOCUS_IE',
  caseContext: 'CASE_CONTEXT',
  previewContext: 'AI_PREVIEW_CONTEXT',
  history: 'HISTORY',
};

const TRUNCATION_SUFFIX = '\n... (truncated)';
const BLOCK_SEPARATOR_JSON_CHARS = 4;
const MIN_TRUNCATABLE_BLOCK_CHARS = 2048;

const wrapContextBlock = (label: string, text: string): string => `[[${label}]]\n${text}\n[[END_${label}]]`;

const safePrefix = (text: string, end: number): string => {
  if (end > 0 && end < text.length) {
    const previous = text.charCodeAt(end - 1);
    const next = text.charCodeAt(end);
    if (previous >= 0xd800 && previous <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
      return text.slice(0, end - 1);
    }
  }
  return text.slice(0, end);
};

const serializedBlockSize = (key: AIContextBlockKey, text: string): number =>
  JSON.stringify(wrapContextBlock(CONTEXT_LABELS[key], text)).length + BLOCK_SEPARATOR_JSON_CHARS;

const truncateToSerializedBudget = (entry: AIContextBlock, text: string, maxChars: number): string => {
  if (serializedBlockSize(entry.key, `${text.slice(0, 1)}${TRUNCATION_SUFFIX}`) > maxChars) return '';

  let low = 0;
  let high = text.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    const candidate = `${safePrefix(text, middle)}${TRUNCATION_SUFFIX}`;
    if (serializedBlockSize(entry.key, candidate) <= maxChars) low = middle;
    else high = middle - 1;
  }

  return `${safePrefix(text, low)}${TRUNCATION_SUFFIX}`;
};

export const applyContextBudget = (
  entries: AIContextBlock[],
  maxSerializedChars: number,
): Partial<Record<AIContextBlockKey, string>> => {
  const result: Partial<Record<AIContextBlockKey, string>> = {};
  let remaining = Math.max(0, maxSerializedChars);
  const orderedEntries = entries
    .filter((entry) => Boolean(entry.text?.trim()))
    .sort((a, b) => a.priority - b.priority);

  for (const entry of orderedEntries) {
    const text = entry.text?.trim();
    if (!text) continue;

    const size = serializedBlockSize(entry.key, text);
    if (size <= remaining) {
      result[entry.key] = text;
      remaining -= size;
      continue;
    }

    if (remaining < MIN_TRUNCATABLE_BLOCK_CHARS) continue;
    const truncated = truncateToSerializedBudget(entry, text, remaining);
    if (!truncated) continue;
    result[entry.key] = truncated;
    remaining -= serializedBlockSize(entry.key, truncated);
  }

  return result;
};

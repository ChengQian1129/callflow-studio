import type { IENode, MessageStep } from '../types/ie';

export interface HttpMessageInfo {
  kind: 'request' | 'response' | 'unknown';
  method?: string;
  status?: string;
  path?: string;
}

const text = (value: unknown): string | undefined => {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  return String(value).trim() || undefined;
};
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const statusValue = (value: unknown) => {
  const candidate = text(value);
  return candidate && /^[1-5]\d{2}$/.test(candidate) ? candidate : undefined;
};
const methodValue = (value: unknown) => {
  const candidate = text(value);
  return candidate && /^[A-Z][A-Z0-9!#$%&'*+.^_`|~-]*$/.test(candidate) ? candidate : undefined;
};

/** Classify HTTP exchanges without confusing a response's inherited request method with its role. */
export function httpMessageInfo(step: MessageStep): HttpMessageInfo | null {
  if (!/(?:\bHTTP(?:\/?2)?\b|\bHTTPS\b|\bSBI\b)/i.test(step.protocol)) return null;

  if (step.capture) {
    // Timeline indexes carry the decoder's header summary while the complete
    // IE tree is loaded only when the user opens a message.
    if (!step.capture.fields?.length && step.capture.http) {
      const summary = step.capture.http;
      return { kind: summary.kind, method: methodValue(summary.method), status: statusValue(summary.status), path: text(summary.path) };
    }
    const values = new Map<string, Set<string>>();
    const visit = (nodes: IENode[]) => {
      for (const node of nodes) {
        if (node.type === 'container') visit(node.children);
        else {
          const field = node.description?.match(/^Wireshark: http2\.headers\.(method|status|path);/)?.[1]
            ?? node.description?.match(/^Wireshark: http2\.(request_in|response_in);/)?.[1];
          const value = text(node.value);
          if (field && value) {
            if (!values.has(field)) values.set(field, new Set());
            values.get(field)!.add(value);
          }
        }
      }
    };
    visit(step.capture.fields ?? []);
    const unique = (field: string) => values.get(field)?.size === 1 ? [...values.get(field)!][0] : undefined;
    const method = methodValue(unique('method'));
    const status = statusValue(unique('status'));
    const normalized = (name: string) => {
      const entries = new Set((step.capture!.fields ?? [])
        .filter(node => node.type !== 'container' && node.id === `http.${name}`)
        .map(node => text((node as { value?: unknown }).value)).filter(Boolean));
      return entries.size === 1 ? [...entries][0] : undefined;
    };
    // Responses often carry only :status on the wire. Their path is retained
    // by the decoder's stream correlation, even when another header was decoded.
    // A conflicting set of directly decoded paths must not use this fallback.
    const path = unique('path') ?? (!values.has('path') ? normalized('path') : undefined);
    // AAT traces expose decoder-normalized HTTP fields at the capture root.
    // Response records retain the correlated request method; status determines their role.
    if (!values.size) {
      const normalizedStatus = statusValue(normalized('status'));
      const normalizedMethod = methodValue(normalized('method'));
      const normalizedPath = normalized('path');
      if (normalizedStatus) return { kind: 'response', status: normalizedStatus, method: normalizedMethod, path: normalizedPath };
      if (normalizedMethod) return { kind: 'request', method: normalizedMethod, path: normalizedPath };
    }
    // A capture may combine multiple decoded records. Contradictory headers cannot establish one role.
    const ambiguous = (values.get('method')?.size ?? 0) > 1 || (values.get('status')?.size ?? 0) > 1;
    // Wireshark's links identify the peer message even when HPACK header context is missing.
    const hasLink = (field: string) => [...values.get(field) ?? []].some(value => /^[1-9]\d*$/.test(value));
    const request = Boolean(method) || hasLink('response_in') || (step.capture.http?.kind === 'request' && !status);
    const response = Boolean(status) || hasLink('request_in');
    const kind = ambiguous || (request && response) ? 'unknown' : response ? 'response' : request ? 'request' : 'unknown';
    // A correlated method describes the request that caused this response. It
    // must not count as a second wire role or override conflicting wire methods.
    const correlatedMethod = kind === 'response' && !values.has('method')
      ? methodValue(normalized('method')) : undefined;
    return { kind, method: method ?? correlatedMethod, status, path };
  }

  const keys = [record(step.message_key), record(step.messageKey)];
  const status = keys.map(key => statusValue(key.http_status) ?? statusValue(record(key.http).status)).find(Boolean);
  const method = keys.map(key => methodValue(key.http_method) ?? methodValue(record(key.http).method)).find(Boolean);
  const path = keys.map(key => {
    const http = record(key.http);
    return text(key.http_uri_template) ?? text(http.uri_template) ?? text(http.path) ?? text(http.uri);
  }).find(Boolean);
  if (status) return { kind: 'response', status, method, path };
  // Explicit response names are also used by older library entries that retain the request method.
  const name = step.messageName.trim();
  const titleStatus = name.match(/^HTTP(?:\/\d(?:\.\d)?)?\s+([1-5]\d{2})(?:\b|$)/i)?.[1];
  if (titleStatus || /(?:^|[_\s-])RESPONSE(?:$|[_\s:(-])/i.test(name)) {
    return { kind: 'response', status: titleStatus, method, path };
  }
  if (method) return { kind: 'request', method, path };
  const titleMethod = name.match(/^(GET|HEAD|POST|PUT|DELETE|CONNECT|OPTIONS|TRACE|PATCH)\s+(\S+)/)?.slice(1);
  if (titleMethod) return { kind: 'request', method: titleMethod[0], path: path ?? titleMethod[1] };
  if (/(?:^|[_\s-])REQUEST(?:$|[_\s:(-])/i.test(name)) return { kind: 'request', path };
  return { kind: 'unknown', path };
}

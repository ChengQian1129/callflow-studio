import type { IENode } from '../types/ie';

type RecordedOperation = {
  kind: 'action' | 'configuration' | 'wait';
  title: string;
  description?: string;
  children?: IENode[];
  payloadFlow?: unknown;
};

function uniqueLeaf(fields: readonly IENode[], id: string): string | undefined {
  const matches = fields.filter(field => field.id === id);
  const field = matches.length === 1 ? matches[0] : undefined;
  return field?.type === 'leaf' && 'value' in field ? String(field.value ?? '') : undefined;
}

/** Recognize the retained local observer receipt, never arbitrary GET traffic.
 * Its original wire fields and source records remain untouched. This also
 * supports older published Cases that predate source-level observer filtering.
 */
function isLocalStateObservation(fields: readonly IENode[]): boolean {
  if (uniqueLeaf(fields, 'http.method') !== 'GET' || uniqueLeaf(fields, 'http.status') !== '200') return false;
  const path = uniqueLeaf(fields, 'http.path');
  if (!path || !/^\/n(?:amf|smf)-oam\/v[1-9]\d*\/callflow-[^/]+\/[^/]+\/(?:state|list)$/.test(path)) return false;
  const bodies = fields.filter(field => field.type === 'container' && field.id === 'json' && field.label === 'JSON payload');
  if (bodies.length !== 1 || bodies[0].type !== 'container') return false;
  const body = bodies[0].children;
  const labels = body.map(field => field.label);
  if (new Set(labels).size !== labels.length) return false;
  const has = (...names: string[]) => names.every(name => body.some(field => field.type === 'leaf' && field.label === name));
  return (body.length === 1 && has('present'))
    || has('supi', 'nativeUeId', 'rmState', 'cmState', 'ranPresent')
    || has('supi', 'nativeUeId', 'sessionCount', 'nativeSessionId')
    || labels.includes('nativeTotalUes') && labels.includes('supiList') && labels.includes('sessionCount');
}

/** Common recorded-Case reading policy, independent of Case ID and audience.
 * Keep real triggers, configuration, waits and application/payload records.
 * A source-detail reference alone cannot make an empty placeholder meaningful.
 * Authored Studio flows are deliberately outside this policy.
 */
export function recordedOperationIsVisible(operation: RecordedOperation): boolean {
  if (operation.payloadFlow || operation.kind !== 'action') return true;
  const fields = operation.children || [];
  if (isLocalStateObservation(fields)) return false;
  return !(fields.length === 0 && !operation.description?.trim()
    && /^(?:action|assertion|check)(?:\s*#\d+)?$/i.test(operation.title.trim()));
}

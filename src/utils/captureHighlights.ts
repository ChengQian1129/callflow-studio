import type { IELeaf, IENode, MessageStep } from '../types/ie';
import { httpMessageInfo } from './httpMessage';

export interface CaptureHighlight { label: string; value: string }

/** Read only capture fields; never fill missing facts from the standard library. */
export function captureHighlights(step: MessageStep): CaptureHighlight[] {
  if (!step.capture) return [];
  const leaves: IELeaf[] = [];
  const bodyLeaves: IELeaf[] = [];
  const walk = (nodes: IENode[], inBody = false) => {
    for (const node of nodes) {
      const body = inBody || /^JSON payload\b/i.test(node.label);
      if (node.type === 'container') walk(node.children, body);
      else { leaves.push(node); if (body) bodyLeaves.push(node); }
    }
  };
  walk(step.capture.fields);
  const unique = (nodes: IELeaf[]) => {
    const values = [...new Set(nodes.map(node => String(node.displayValue ?? node.value ?? '').trim()).filter(Boolean))];
    return values.length === 1 ? values[0] : undefined;
  };
  const decoded = (field: string) => unique(leaves.filter(node => node.description?.startsWith(`Wireshark: ${field};`)));
  const json = (label: string) => unique(bodyLeaves.filter(node => node.label === label));
  const result: CaptureHighlight[] = [];
  const add = (label: string, value: string | undefined) => { if (value) result.push({ label, value }); };
  const http = httpMessageInfo(step);
  const method = decoded('http2.headers.method') ?? http?.method;
  const path = decoded('http2.headers.path') ?? http?.path;
  add('Request', method && path ? `${method} ${path}` : method);
  if (!method) add('Request path', path);
  add('HTTP status', decoded('http2.headers.status') ?? http?.status);
  add('Session ID', json('pduSessionId'));
  add('DNN', json('dnn'));
  add('Request type', json('requestType'));
  add('Cause', json('cause'));
  // Explicit decoder names avoid treating unrelated numeric fields as identifiers.
  if (!result.length) {
    add('AMF UE ID', decoded('ngap.AMF_UE_NGAP_ID'));
    add('RAN UE ID', decoded('ngap.RAN_UE_NGAP_ID'));
    add('PFCP sequence number', decoded('pfcp.seqno'));
  }
  return result;
}

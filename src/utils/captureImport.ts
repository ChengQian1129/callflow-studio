import type { CapturedRadioBearer, MessageStep } from '../types/ie';

export type CaptureImportDraft = { name: string; steps: MessageStep[]; assetId: string };
export type RetainedCaptureSelection = {
  assetId: string;
  pcapSha256: string;
  decodeRevision?: string;
  caseRevision?: number;
  includedMessageIds: string[];
  focusMessageId?: string;
  insertAfter: { id: string; stepNumber: number } | null;
};
export type SctpAssociation = { index: string; section: string; interfaceId: string; scope: string };
export type CaptureImportMessage = {
  id: string; protocol: string; messageName: string; frames: number[]; frameCount: number;
  warnings: string[]; src: string; dst: string; src_port: string; dst_port: string;
  counterpart: { id: string; frames: number[]; frameCount: number;
    http?: NonNullable<MessageStep['capture']>['http'] | null } | null;
  sip?: { method: string; cseq: string; status?: string; finalStatuses?: string[]; transactionSize?: number; retransmissionOf?: string };
  ngap?: { ranUeId?: string; amfUeId?: string; association?: SctpAssociation };
  pfcp?: { sequence: string; seid?: string; cause?: string; fSeidIpv4?: string };
  radioBearer?: CapturedRadioBearer;
  ftpStream?: string;
  templateMatch?: { title: string; bookmark: boolean; hidden: boolean };
};
export type CaptureImportPage = { messages: CaptureImportMessage[]; page: number; pageSize: number; matchedCount: number };
export type FxtSessionOutcome = 'success' | 'failure' | 'late' | 'timeout' | 'incomplete';
export type CaptureSessionOutcome = 'connected' | 'released' | 'rejected' | 'cancelled' | 'challenged' | 'partial' | FxtSessionOutcome;
export type CaptureSessionResult = { messageId: string; frame: number; sender: string; recipient: string; status: string;
  outcome?: CaptureSessionOutcome; fieldId?: string;
  acknowledgement?: Pick<CaptureSessionResult, 'messageId' | 'frame' | 'sender' | 'recipient'>;
  errorOrigin?: Pick<CaptureSessionResult, 'messageId' | 'frame' | 'sender'> & {
    function: string; side: 'calling' | 'called'; basis: 'same-run-evidence' | 'endpoint-transaction';
  };
};
export type CaptureSession = {
  id: string; caller: string; callee: string; callId: string; firstFrame: number; lastFrame: number;
  startTime: string; endTime: string; outcome: CaptureSessionOutcome; messageCount: number; includesFocus?: boolean;
  kind?: 'fxt'; name?: string; reason?: string;
  results: Partial<Record<CaptureSessionOutcome, CaptureSessionResult>>; branches: CaptureSessionResult[];
};
export type CaptureSessionPage = { sessions: CaptureSession[]; page: number; pageSize: number; matchedCount: number };

export function radioBearerLabel(observation: CapturedRadioBearer) {
  return [observation.ueId ? `UE ${observation.ueId}` : 'Unknown UE', observation.direction === 'unknown' ? 'Unknown direction' : observation.direction,
    observation.bearerType ? `${observation.bearerType}${observation.bearerId ?? ' · Unknown ID'}` : 'Unknown bearer',
    observation.sn !== undefined && `SN ${observation.sn}`, observation.ackSn !== undefined && `ACK_SN ${observation.ackSn}`,
    !!observation.nackSn?.length && `NACK_SN ${observation.nackSn.join(', ')}`,
    observation.firstMissingCount !== undefined && `First missing COUNT ${observation.firstMissingCount}`,
    observation.repeated && 'Repeated SN indicated'].filter(Boolean).join(' · ');
}
export type CaptureImportJob = {
  id: string; state: 'awaiting_upload' | 'queued' | 'decoding' | 'ready' | 'failed' | 'cancelled';
  filename: string; format?: 'pcap' | 'pcapng'; sha256?: string; error?: string; decoderProfile?: string;
  nodeConfig?: { filename: string; kind: 'hosts' | 'topology'; sha256: string };
  fxt?: { filename: string; sha256: string };
  analysisProfile?: { id: string; label: string; sha256: string; ftpControlPort?: number };
  rotationParts?: Array<{ part: number; filename: string; frameCount: number; firstFrame: number; format: 'pcap' | 'pcapng'; sha256: string }>;
  summary?: { packetCount: number; messageCount: number; unrepresentedPacketCount: number;
    protocols: string[]; undecodedDlt152Packets?: number; undecodedDlt149Packets?: number;
    templateMatchCount?: number; templateSessionCount?: number; templateSessionTypes?: number };
};
export type PendingCaptureImport = { id: string; selected: string[] };

const captureTaskKey = (owner: number) => `callflow.capture-import.v1.${owner}`;

export function readPendingCapture(owner: number | undefined): PendingCaptureImport | null {
  if (owner === undefined) return null;
  try {
    const data = JSON.parse(localStorage.getItem(captureTaskKey(owner)) || 'null');
    if (typeof data?.id !== 'string' || !/^[a-f0-9]{32}$/.test(data.id)) return null;
    const selected = Array.isArray(data.selected)
      ? data.selected.filter((id: unknown) => typeof id === 'string' && /^(f\d+p\d+|h\d+)$/.test(id)) : [];
    return { id: data.id, selected };
  } catch {
    return null;
  }
}

export function rememberPendingCapture(owner: number | undefined, task: PendingCaptureImport) {
  if (owner === undefined) return;
  try { localStorage.setItem(captureTaskKey(owner), JSON.stringify(task)); } catch { /* The open dialog still holds the task. */ }
}

export function forgetPendingCapture(owner: number | undefined, id: string) {
  if (owner === undefined || readPendingCapture(owner)?.id !== id) return;
  try { localStorage.removeItem(captureTaskKey(owner)); } catch { /* The server state is authoritative. */ }
}

export function newCaptureImportId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
}

export class CaptureImportRequestError extends Error {
  constructor(message: string, public status: number) { super(message); }
}
export class CaptureImportConnectionError extends Error {}
export const isPrivateCaptureUrl = (url: string) => /^\/api\/capture-imports\/[a-f0-9]{32}\/(?:original|parts\/[1-9]\d?|messages\/(?:f\d+p\d+|h\d+))$/.test(url);

export async function captureImportJson<T>(url: string, token: string, options: RequestInit = {}): Promise<T> {
  if (!url.startsWith('/api/capture-imports')) throw new Error('Invalid capture import URL.');
  const headers = new Headers(options.headers);
  headers.set('Authorization', `Bearer ${token}`);
  const response = await fetch(url, { ...options, headers, credentials: 'same-origin', cache: 'no-store' }).catch(cause => {
    if (options.signal?.aborted || !(cause instanceof TypeError)) throw cause;
    throw new CaptureImportConnectionError('The connection to capture import was interrupted.');
  });
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    throw new CaptureImportRequestError(data?.message || `Capture import failed (HTTP ${response.status}).`, response.status);
  }
  try {
    return await response.json() as T;
  } catch (cause) {
    if (options.signal?.aborted) throw cause;
    throw new CaptureImportConnectionError('The capture import response could not be read.');
  }
}

/** Bearer credentials are never sent to arbitrary URLs stored in a Case. */
export async function capturedAssetFetch(url: string, token: string | null, signal?: AbortSignal) {
  if (!isPrivateCaptureUrl(url)) return fetch(url, { signal });
  if (!token) throw new Error('Sign in to open this private capture.');
  return fetch(url, { signal, headers: { Authorization: `Bearer ${token}` },
    credentials: 'same-origin', cache: 'no-store' });
}

export async function downloadPrivateCapture(url: string, token: string | null, format: string, filename?: string) {
  if (!isPrivateCaptureUrl(url)) throw new Error('Invalid private capture URL.');
  const response = await capturedAssetFetch(url, token);
  if (!response.ok) throw new Error('Original capture unavailable for this account. Sign in again or reopen your Case.');
  downloadCaptureBlob(await response.blob(), filename || `capture.${format === 'pcapng' ? 'pcapng' : 'pcap'}`);
}

export async function downloadCaptureAnalysis(assetId: string, filters: string, body: object, token: string, signal: AbortSignal) {
  if (!/^[a-f0-9]{32}$/.test(assetId)) throw new Error('Invalid capture import ID.');
  const response = await fetch(`/api/capture-imports/${assetId}/analysis-export?${new URLSearchParams(filters)}`, {
    method: 'POST', signal, credentials: 'same-origin', cache: 'no-store',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    throw new CaptureImportRequestError(data.message || 'Capture analysis export failed.', response.status);
  }
  const blob = await response.blob();
  if (!signal.aborted) downloadCaptureBlob(blob, 'capture-analysis.ndjson');
}

function downloadCaptureBlob(blob: Blob, filename: string) {
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = objectUrl;
  link.download = filename;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
}

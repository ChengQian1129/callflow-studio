import type { CaseRecord, PendingCaseWrite } from '../types/case';
import type { LocalCaseDraftPayload } from './localCaseDraft';
import { isStorageQuotaError, largeCaseStorage, preferLargeCaseStorage, writeRecordPrefix } from './largeCaseStorage';
import { isSourceBound } from './contentSession';

const operationKey = (ownerId: number, id: string) => `callflow.studio.caseWrite.v1.user-${ownerId}.${id}`;
export const newSaveOperationId = () => crypto.randomUUID();

export function persistCaseWrite(storage: Storage, operation: PendingCaseWrite) {
  storage.setItem(operationKey(operation.ownerId, operation.id), JSON.stringify(operation));
}

export function readCaseWrite(storage: Storage, ownerId: number, id: string): PendingCaseWrite {
  return parseCaseWrite(storage.getItem(operationKey(ownerId, id)), ownerId, id);
}

function parseCaseWrite(raw: string | null, ownerId: number, id: string): PendingCaseWrite {
  const value = raw ? JSON.parse(raw) as PendingCaseWrite : null;
  if (!value || value.ownerId !== ownerId || value.id !== id || !/^[A-Za-z0-9_-]{16,80}$/.test(id)
    || !Number.isSafeInteger(ownerId) || ownerId <= 0
    || typeof value.body !== 'string' || !value.source || !value.intent || typeof value.source.caseName !== 'string'
    || typeof value.source.conversationId !== 'string' || typeof value.source.isPublicCase !== 'boolean'
    || typeof value.intent.forceNew !== 'boolean' || typeof value.intent.resetConversation !== 'boolean'
    || !['case', 'procedure'].includes(value.intent.kind)
    || !(value.method === 'POST' && value.path === '/api/cases' && value.revision === undefined
      || value.method === 'PUT' && /^\/api\/cases\/[1-9][0-9]*$/.test(value.path)
        && Number.isSafeInteger(value.revision) && value.revision! > 0)) {
    throw new Error('The pending save could not be restored. Keep or export this draft before saving a separate copy.');
  }
  const body = JSON.parse(value.body);
  if (!body || typeof body !== 'object' || typeof body.name !== 'string' || !Array.isArray(body.content?.sequence)) {
    throw new Error('The pending save contains unreadable content. Your draft is kept.');
  }
  return value;
}

export function removeCaseWrite(storage: Storage, operation: PendingCaseWrite) {
  try { storage.removeItem(operationKey(operation.ownerId, operation.id)); } catch { /* Acknowledged draft no longer points here. */ }
}

export async function persistBrowserCaseWrite(operation: PendingCaseWrite) {
  const raw = JSON.stringify(operation);
  if (typeof indexedDB === 'undefined' || !preferLargeCaseStorage(raw) || isSourceBound(operation.body)) {
    try { localStorage.setItem(operationKey(operation.ownerId, operation.id), raw); return; }
    catch (error) { if (!isStorageQuotaError(error) || isSourceBound(operation.body)) throw error; }
  }
  await largeCaseStorage(`user-${operation.ownerId}`).add(`${writeRecordPrefix}${operation.id}`, raw);
}

export async function readBrowserCaseWrite(ownerId: number, id: string) {
  const legacy = localStorage.getItem(operationKey(ownerId, id));
  const raw = legacy ?? (typeof indexedDB === 'undefined' ? undefined : await largeCaseStorage(`user-${ownerId}`).read(`${writeRecordPrefix}${id}`));
  return parseCaseWrite(raw ?? null, ownerId, id);
}

export function removeBrowserCaseWrite(operation: PendingCaseWrite) {
  removeCaseWrite(localStorage, operation);
  if (typeof indexedDB !== 'undefined') void largeCaseStorage(`user-${operation.ownerId}`)
    .remove(`${writeRecordPrefix}${operation.id}`).catch(() => {});
}

export function matchesSavedDraft(operation: PendingCaseWrite, draft: LocalCaseDraftPayload) {
  const content = JSON.parse(operation.body).content;
  const core = (sequence: unknown, lanes: unknown, roles: unknown, description: unknown, walkthroughs: unknown, source: unknown) =>
    JSON.stringify([sequence, lanes ?? false, roles ?? null, description ?? '', walkthroughs ?? [], source ?? null]);
  return draft.caseName === operation.source.caseName && draft.conversationId === operation.source.conversationId
    && draft.isPublicCase === operation.source.isPublicCase
    && core(draft.sequence, draft.useInstanceLanes, draft.instanceRoleMap, draft.caseDescription, draft.walkthroughs, draft.walkthroughSource)
      === core(content.sequence, content.useInstanceLanes, content.instanceRoleMap, content.description, content.walkthroughs, content.walkthroughSource);
}

export class CaseWriteError extends Error {
  constructor(message: string, public uncertain: boolean, public code?: string, public status?: number) { super(message); }
}

export async function sendCaseWrite(operation: PendingCaseWrite, token: string): Promise<CaseRecord> {
  let response: Response;
  try {
    response = await fetch(operation.path, { method: operation.method,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`,
        'Idempotency-Key': operation.id, ...(operation.revision ? { 'If-Match': `"${operation.revision}"` } : {}) },
      body: operation.body });
  } catch {
    throw new CaseWriteError('The save result is unknown. Your draft is kept. Retry Save to confirm the same operation.', true);
  }
  let data: Record<string, unknown>;
  try { data = await response.json(); }
  catch { throw new CaseWriteError('The save response could not be confirmed. Retry Save to check the same operation.', true); }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new CaseWriteError('The save response could not be confirmed. Retry Save to check the same operation.', true);
  if (!response.ok) throw new CaseWriteError(response.status >= 500
    ? 'The save result is unknown. Your draft is kept. Retry Save to confirm the same operation.'
    : typeof data.message === 'string' ? data.message : 'Could not save this case.',
    response.status >= 500, typeof data.error === 'string' ? data.error : undefined, response.status);
  if (!Number.isSafeInteger(data.id) || Number(data.id) <= 0 || !Number.isSafeInteger(data.revision) || Number(data.revision) <= 0
    || operation.method === 'PUT' && operation.path !== `/api/cases/${data.id}`) {
    throw new CaseWriteError('The server did not confirm the saved Case identity and revision. Retry Save to check the same operation.', true);
  }
  return data as unknown as CaseRecord;
}

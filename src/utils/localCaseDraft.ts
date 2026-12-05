import type { TestStep } from '../types/ie';
import type { InstanceRoleMapV1 } from './roles';
import type { SavedCaseLink } from '../types/case';
import { draftRecordPrefix, isStorageQuotaError, largeCaseStorage, preferLargeCaseStorage } from './largeCaseStorage';
import { isSourceBound } from './contentSession';
import { desktopEnvironment } from './desktopEnvironment';
import { readWalkthroughBinding, readWalkthroughs, type Walkthrough, type WalkthroughBinding } from './walkthrough';

// Adapted from SDU f3fbf89: isolated editor records, non-destructive recovery.
// Preserve old unassigned slots byte-for-byte; never infer an owner from login.
export const LEGACY_CASE_DRAFT_STORAGE_KEY = 'callflow.studio.caseDraft.v1';
export const LEGACY_LAB_DRAFT_STORAGE_KEY = 'callflow.lab.caseDraft.v2';
export const UNSCOPED_CASE_DRAFT_STORAGE_PREFIX = 'callflow.studio.caseDraft.v2.';
export const CASE_DRAFT_STORAGE_PREFIX = 'callflow.studio.caseDraft.v3.';
export const CASE_DRAFT_SESSION_KEY = 'callflow.studio.caseDraft.active.v3.anonymous';
const draftScope = (ownerId: number | null) => {
  if (ownerId === null) return 'anonymous';
  if (!Number.isSafeInteger(ownerId) || ownerId <= 0) throw new Error('Invalid draft account');
  return `user-${ownerId}`;
};
export const caseDraftStoragePrefix = (ownerId: number | null = null) => `${CASE_DRAFT_STORAGE_PREFIX}${draftScope(ownerId)}.`;
export const caseDraftSessionKey = (ownerId: number | null = null) => `callflow.studio.caseDraft.active.v3.${draftScope(ownerId)}`;

export interface LocalCaseDraftPayload {
  sequence: TestStep[];
  walkthroughs?: Walkthrough[];
  walkthroughSource?: WalkthroughBinding;
  useInstanceLanes?: boolean;
  instanceRoleMap?: InstanceRoleMapV1 | null;
  caseName?: string;
  caseDescription?: string;
  conversationId?: string;
  isPublicCase?: boolean;
  serverCase?: SavedCaseLink;
  pendingSaveId?: string;
}

export interface LocalCaseDraftRecord {
  id: string;
  savedAt: number;
  payload: LocalCaseDraftPayload | null;
  raw: string;
  observation?: boolean;
}

// Never persist tokens or permission flags. A locator is only a continuation hint.
const draftPayload = (input: LocalCaseDraftPayload): LocalCaseDraftPayload => ({
  sequence: input.sequence,
  ...(input.walkthroughs?.length ? { walkthroughs: input.walkthroughs } : {}),
  ...(input.walkthroughSource ? { walkthroughSource: input.walkthroughSource } : {}),
  useInstanceLanes: input.useInstanceLanes,
  instanceRoleMap: input.instanceRoleMap,
  caseName: input.caseName,
  caseDescription: input.caseDescription,
  conversationId: input.conversationId,
  isPublicCase: input.isPublicCase,
  serverCase: input.serverCase,
  pendingSaveId: input.pendingSaveId,
});

export const caseDraftStorageKey = (id: string, ownerId: number | null = null) => `${caseDraftStoragePrefix(ownerId)}${id}`;

function parseRecord(id: string, raw: string): LocalCaseDraftRecord {
  try {
    const parsed = JSON.parse(raw);
    const payload = parsed?.payload;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload) || !Array.isArray(payload.sequence)) {
      throw new Error('Invalid draft');
    }
    if (['caseName', 'caseDescription', 'conversationId'].some(key => payload[key] !== undefined && typeof payload[key] !== 'string')
      || ['useInstanceLanes', 'isPublicCase'].some(key => payload[key] !== undefined && typeof payload[key] !== 'boolean')
      || (payload.instanceRoleMap != null && (typeof payload.instanceRoleMap !== 'object' || Array.isArray(payload.instanceRoleMap)))) {
      throw new Error('Invalid draft metadata');
    }
    if (payload.serverCase !== undefined && (!payload.serverCase ||
      !['ownerId', 'caseId', 'revision'].every(key => Number.isSafeInteger(payload.serverCase[key]) && payload.serverCase[key] > 0))) {
      throw new Error('Invalid Case continuation hint');
    }
    if (payload.pendingSaveId !== undefined && (typeof payload.pendingSaveId !== 'string'
      || !/^[A-Za-z0-9_-]{16,80}$/.test(payload.pendingSaveId))) throw new Error('Invalid pending save');
    if (payload.walkthroughs !== undefined && !readWalkthroughs(payload.walkthroughs)) throw new Error('Invalid walkthroughs');
    if (payload.walkthroughSource !== undefined && !readWalkthroughBinding(payload.walkthroughSource)) throw new Error('Invalid walkthrough source');
    return { id, savedAt: Number.isFinite(parsed?.savedAt) ? parsed.savedAt : 0,
      payload: draftPayload(payload), raw };
  } catch {
    return { id, savedAt: 0, payload: null, raw };
  }
}

/** Each editor writes its own record, including reloads and duplicated tabs.
 * A session pointer selects a read source; writing never changes that source.
 * No shared index, pruning, deletion or cross-tab merge is performed.
 */
export function createCaseDraftStore(local: Storage, session: Storage | null, ownerId: number | null = null) {
  const prefix = caseDraftStoragePrefix(ownerId);
  const sessionKey = caseDraftSessionKey(ownerId);
  const id = typeof crypto.randomUUID === 'function' ? crypto.randomUUID()
    : Array.from(crypto.getRandomValues(new Uint32Array(4)), value => value.toString(16).padStart(8, '0')).join('-');
  const readRecord = (recordId: string): LocalCaseDraftRecord | null => {
    const raw = local.getItem(caseDraftStorageKey(recordId, ownerId));
    return raw === null ? null : parseRecord(recordId, raw);
  };
  return {
    id,
    readRecord,
    read(): LocalCaseDraftRecord | null {
      const own = readRecord(id);
      if (own) return own;
      let sourceId: string | null = null;
      try { sourceId = session?.getItem(sessionKey) ?? null; } catch { /* Manual recovery still works. */ }
      if (sourceId) {
        const source = readRecord(sourceId);
        if (source) return source;
      }
      // A new tab must not auto-adopt another editor, account or unassigned slot.
      return null;
    },
    write(input: LocalCaseDraftPayload) {
      const savedAt = Date.now();
      local.setItem(caseDraftStorageKey(id, ownerId), JSON.stringify({ savedAt, payload: draftPayload(input) }));
      let reloadLinked = Boolean(session);
      try { session?.setItem(sessionKey, id); } catch { reloadLinked = false; }
      return { savedAt, reloadLinked };
    },
    list(): LocalCaseDraftRecord[] {
      const ids: string[] = [];
      for (let index = 0; index < local.length; index += 1) {
        const key = local.key(index);
        if (key?.startsWith(prefix)) ids.push(key.slice(prefix.length));
      }
      const own = readRecord(id);
      const seen = new Set(own?.payload ? [JSON.stringify(own.payload)] : []);
      const result: LocalCaseDraftRecord[] = [];
      for (const recordId of ids) {
        if (recordId === id) continue;
        const record = readRecord(recordId);
        if (!record || record.observation) continue;
        if (record.payload) {
          const signature = JSON.stringify(record.payload);
          if (seen.has(signature)) continue;
          seen.add(signature);
          if (!record.payload.sequence.length && !record.payload.walkthroughs?.length && !record.payload.caseName && !record.payload.caseDescription) continue;
        }
        result.push(record);
      }
      return result.sort((left, right) => right.savedAt - left.savedAt);
    },
  };
}

export type CaseDraftStore = ReturnType<typeof createCaseDraftStore>;
export function createBrowserCaseDraftStore(ownerId: number | null = null) {
  const resumesDesktopDraft = ownerId !== null && desktopEnvironment()?.canResumePrimaryDraft === true;
  let session: Storage | null = null;
  try { session = window.sessionStorage; } catch { /* Save locally and offer manual recovery. */ }
  const local = window.localStorage;
  const legacy = createCaseDraftStore(local, session, ownerId);
  // The single primary desktop window keeps its own recovery pointer across launches.
  const activeStorage = resumesDesktopDraft ? local : session;
  const activeKey = resumesDesktopDraft ? `callflow.studio.caseDraft.desktopActive.v3.${draftScope(ownerId)}` : caseDraftSessionKey(ownerId);
  const durable = typeof indexedDB !== 'undefined' ? largeCaseStorage(draftScope(ownerId)) : null;
  const recordKey = (id: string) => `${draftRecordPrefix}${id}`;
  let useDurable = false;
  let pending = Promise.resolve<unknown>(undefined);
  const attach = (large = false) => {
    if (!activeStorage) return false;
    try { activeStorage.setItem(activeKey, large ? recordKey(legacy.id) : legacy.id); return true; } catch { return false; }
  };
  const readRecord = async (id: string) => {
    const record = legacy.readRecord(id);
    if (record || !durable) return record;
    const raw = await durable.read(recordKey(id));
    return raw === undefined ? null : parseRecord(id, raw);
  };
  const write = (input: LocalCaseDraftPayload, isCurrent = () => true) => {
    const task = pending.then(async () => {
      const savedAt = Date.now();
      const payload = draftPayload(input);
      const raw = JSON.stringify({ savedAt, payload });
      const key = caseDraftStorageKey(legacy.id, ownerId);
      const large = useDurable || preferLargeCaseStorage(raw);
      if (!durable || !large || isSourceBound(payload)) {
        try {
          local.setItem(key, raw);
          if (useDurable) { await durable?.remove(recordKey(legacy.id)); useDurable = false; }
          return { savedAt, reloadLinked: isCurrent() && attach() };
        }
        catch (error) { if (!durable || !isStorageQuotaError(error) || isSourceBound(payload)) throw error; }
      }
      await durable.write(recordKey(legacy.id), raw);
      useDurable = true;
      local.removeItem(key);
      return { savedAt, reloadLinked: isCurrent() && attach(true) };
    });
    pending = task.catch(() => undefined);
    return task;
  };
  return {
    id: legacy.id,
    readRecord,
    async read() {
      const own = useDurable ? await readRecord(legacy.id) : legacy.readRecord(legacy.id);
      if (own) return own;
      let id: string | null = null;
      try { id = activeStorage?.getItem(activeKey) ?? null; } catch { /* Manual recovery still works. */ }
      if (!id) return null;
      if (!id.startsWith(draftRecordPrefix)) return legacy.readRecord(id);
      const raw = await durable?.read(id);
      if (raw === undefined) throw new Error('The large local draft could not be restored.');
      return parseRecord(id.slice(draftRecordPrefix.length), raw);
    },
    write,
    async list() {
      const records = legacy.list();
      if (!durable) return records;
      const own = await readRecord(legacy.id);
      const seen = new Set([own, ...records].flatMap(record => record?.payload ? [JSON.stringify(record.payload)] : []));
      for (const key of await durable.keys(draftRecordPrefix)) {
        const id = key.slice(draftRecordPrefix.length);
        if (id === legacy.id || records.some(record => record.id === id)) continue;
        const record = await readRecord(id);
        if (!record) continue;
        if (record.payload) {
          const signature = JSON.stringify(record.payload);
          if (seen.has(signature) || !record.payload.sequence.length && !record.payload.walkthroughs?.length && !record.payload.caseName && !record.payload.caseDescription) continue;
          seen.add(signature);
        }
        records.push(record);
      }
      return records.sort((left, right) => right.savedAt - left.savedAt);
    },
  };
}

export type BrowserCaseDraftStore = ReturnType<typeof createBrowserCaseDraftStore>;

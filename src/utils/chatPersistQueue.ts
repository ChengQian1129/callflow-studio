import type { ChatMessage } from '../types/chat';
import type { PersistQueueSnapshot } from '../hooks/useReliablePersistQueue';
import { isSourceBound } from './contentSession';

export interface PersistQueueJob {
  id: string;
  ownerId: number;
  version: string;
  conversationId: string;
  message: ChatMessage;
  attempts: number;
  status: 'pending' | 'running' | 'waiting' | 'error';
  lastError?: string;
  storageError?: string;
}
export interface QueueExport {
  jobId: string;
  version: string;
  conversationId: string;
  message: ChatMessage;
}
const STORE = 'pendingMessages';
// The ownerless v1 database is deliberately never opened or adopted.
const openDb = (ownerId: number): Promise<IDBDatabase> => new Promise((resolve, reject) => {
  if (typeof indexedDB === 'undefined') { reject(new Error('Browser queue storage is unavailable. Keep this tab open until chat is saved.')); return; }
  const request = indexedDB.open(`callflow.aiQueue.v2.user-${ownerId}`, 1);
  request.onupgradeneeded = () => request.result.createObjectStore(STORE, { keyPath: 'id' });
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(new Error('Could not open browser queue storage. Keep this tab open until chat is saved.'));
  request.onblocked = () => reject(new Error('Browser queue storage is blocked. Keep this tab open until chat is saved.'));
});
async function withStore<T>(ownerId: number, mode: IDBTransactionMode, action: (store: IDBObjectStore, result: (value: T) => void) => void): Promise<T> {
  const db = await openDb(ownerId);
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      let value: T;
      tx.oncomplete = () => resolve(value);
      tx.onabort = tx.onerror = () => reject(new Error('Could not update browser queue storage. Keep this tab open until chat is saved.'));
      action(tx.objectStore(STORE), result => { value = result; });
    });
  } finally { db.close(); }
}
const putRecord = (job: PersistQueueJob, replace: boolean) => {
  const record = structuredClone(job);
  return withStore<void>(job.ownerId, 'readwrite', store => {
    const request = store.get(record.id);
    request.onsuccess = () => {
      if (replace || request.result?.version === record.version) store.put(record);
    };
  });
};
// Old acknowledgements cannot remove a newer replacement, including from another tab.
const deleteRecord = (job: PersistQueueJob) => withStore<void>(job.ownerId, 'readwrite', store => {
  const request = store.get(job.id);
  request.onsuccess = () => { if (request.result?.version === job.version) store.delete(job.id); };
});
const loadRecords = (ownerId: number) => withStore<PersistQueueJob[]>(ownerId, 'readonly', (store, result) => {
  const request = store.getAll();
  request.onsuccess = () => result(request.result.filter((job: PersistQueueJob) => job.ownerId === ownerId && job.id && job.version && job.message && job.conversationId));
});

/** One authenticated runtime. Tokens never enter storage; continuations check its lifetime. */
export class QueueRuntime {
  private jobs = new Map<string, PersistQueueJob>();
  private paused = new Set<string>();
  private timers = new Set<ReturnType<typeof setTimeout>>();
  private controllers = new Set<AbortController>();
  private writes = new Map<Promise<unknown>, string>();
  private activeWrites = new Map<string, Promise<void>>();
  private hydration: Promise<void> = Promise.resolve();
  private enabled = false;
  private epoch = 0;
  private processing = false;
  constructor(private ownerId: number | null, private token: string | null,
    private isCurrent: () => boolean, private report: (snapshot: PersistQueueSnapshot) => void,
    private onSynced: (id: string) => void) {}
  private live = (epoch = this.epoch) => this.enabled && this.isCurrent() && epoch === this.epoch && this.ownerId !== null && Boolean(this.token);
  getAuthToken = () => this.live() ? this.token : null;
  whenReady = async () => { await this.hydration; };
  private update = () => {
    if (!this.live()) return;
    const state: PersistQueueSnapshot = { pending: 0, running: 0, waiting: 0, error: 0, total: this.jobs.size };
    for (const job of this.jobs.values()) {
      state[job.status]++;
      if (job.storageError || job.lastError) state.lastError = job.storageError || job.lastError;
    }
    this.report(state);
  };
  private track = async (job: PersistQueueJob, action: Promise<unknown>) => {
    this.writes.set(action, job.conversationId);
    try { await action; } finally { this.writes.delete(action); }
  };
  private persist = async (job: PersistQueueJob, replace = false) => {
    if (isSourceBound(job)) return; // Explicit protected lineage is never durable here.
    try { await this.track(job, putRecord(job, replace)); job.storageError = undefined; }
    catch (error) { job.storageError = error instanceof Error ? error.message : 'Browser queue storage failed.'; }
    this.update();
  };
  start = () => {
    this.enabled = true;
    const epoch = ++this.epoch;
    this.processing = false;
    for (const job of this.jobs.values()) job.status = 'pending';
    if (!this.live(epoch)) return;
    this.hydration = (async () => {
      try {
        const records = await loadRecords(this.ownerId!);
        if (!this.live(epoch)) return;
        for (const record of records) {
          if (isSourceBound(record)) { await deleteRecord(record); continue; }
          if (!this.jobs.has(record.id)) this.jobs.set(record.id, { ...record, status: 'pending', attempts: 0 });
        }
      } catch { /* Sending can still succeed; persist reports failures per unsaved message. */ }
      if (this.live(epoch)) { this.update(); this.process(); }
    })();
  };
  stop = () => {
    this.enabled = false; ++this.epoch;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    for (const controller of this.controllers) controller.abort();
    this.controllers.clear();
  };
  private retry = (job: PersistQueueJob, epoch: number) => {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      if (!this.live(epoch) || this.jobs.get(job.id) !== job || job.status !== 'waiting') return;
      job.status = 'pending'; this.process();
    }, Math.min(8000, 400 * 2 ** Math.min(job.attempts - 1, 5)));
    this.timers.add(timer);
  };
  private run = async (job: PersistQueueJob, epoch: number) => {
    job.status = 'running'; job.attempts++; this.update();
    await this.persist(job);
    if (!this.live(epoch) || this.jobs.get(job.id) !== job) return;
    const controller = new AbortController(); this.controllers.add(controller);
    try {
      const { conversationId: _conversationId, ...message } = job.message;
      const response = await fetch('/api/ai/chat/history', { method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.token}` },
        body: JSON.stringify({ conversationId: job.conversationId, message }), signal: controller.signal });
      if (!this.live(epoch) || this.jobs.get(job.id) !== job) return;
      if (!response.ok) throw new Error(`Chat save failed (HTTP ${response.status}). Unsaved messages remain queued.`);
      await deleteRecord(job).catch(() => {}); // Idempotent replay if local removal fails.
      if (!this.live(epoch) || this.jobs.get(job.id) !== job) return;
      this.jobs.delete(job.id); this.onSynced(job.id);
    } catch (error) {
      if (!this.live(epoch) || this.jobs.get(job.id) !== job) return;
      job.lastError = error instanceof Error ? error.message : 'Chat save failed.';
      job.status = job.attempts >= 8 ? 'error' : 'waiting';
      await this.persist(job);
      if (this.live(epoch) && job.status === 'waiting') this.retry(job, epoch);
    } finally { this.controllers.delete(controller); this.update(); }
  };
  private process = () => {
    if (!this.live() || this.processing) return;
    const epoch = this.epoch; this.processing = true;
    void (async () => {
      await this.hydration;
      try {
        while (this.live(epoch)) {
          const job = [...this.jobs.values()].find(item => item.status === 'pending' && !this.paused.has(item.conversationId));
          if (!job) break;
          const pending = this.run(job, epoch);
          this.activeWrites.set(job.conversationId, pending);
          try { await pending; } finally { if (this.activeWrites.get(job.conversationId) === pending) this.activeWrites.delete(job.conversationId); }
        }
      } finally { if (this.live(epoch)) { this.processing = false; this.update(); } }
    })();
  };
  forceFlush = () => {
    if (!this.live()) return;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    for (const job of this.jobs.values()) if (job.status === 'waiting' || job.status === 'error') {
      job.status = 'pending'; job.attempts = 0; job.lastError = undefined;
    }
    this.update(); this.process();
  };
  enqueueJob = (message: ChatMessage, overrideConversationId?: string) => {
    if (!this.live() || !message?.id) return;
    const conversationId = overrideConversationId ?? message.conversationId;
    if (!conversationId || this.paused.has(conversationId)) return;
    const entry: PersistQueueJob = { id: message.id, ownerId: this.ownerId!, version: crypto.randomUUID(),
      conversationId, message: structuredClone({ ...message, conversationId }), attempts: 0, status: 'pending' };
    this.jobs.set(entry.id, entry); this.update(); void this.persist(entry, true); this.process();
  };
  getJobById = (id: string) => this.live() ? this.jobs.get(id) : undefined;
  exportJobs = (limit = 20): QueueExport[] => this.live() ? [...this.jobs.values()]
    .filter(job => !this.paused.has(job.conversationId)).slice(0, limit)
    .map(job => ({ jobId: job.id, version: job.version, conversationId: job.conversationId, message: structuredClone(job.message) })) : [];
  acknowledgeJobs = async (entries: QueueExport[]) => {
    const epoch = this.epoch;
    for (const entry of entries) {
      if (!this.live(epoch)) return;
      const job = this.jobs.get(entry.jobId);
      if (!job || job.version !== entry.version) continue;
      await deleteRecord(job).catch(() => {});
      if (!this.live(epoch) || this.jobs.get(job.id) !== job) continue;
      this.jobs.delete(job.id); this.onSynced(job.id);
    }
    this.update();
  };
  clearConversation = async (conversationId: string, clearRemote: () => Promise<void>) => {
    const epoch = this.epoch;
    const check = () => { if (!this.live(epoch)) throw new Error('Account changed. Reopen this conversation in the original account.'); };
    check();
    if (this.paused.has(conversationId)) throw new Error('Conversation reset is already in progress.');
    this.paused.add(conversationId);
    try {
      await this.hydration; check();
      await this.activeWrites.get(conversationId); check();
      await Promise.all([...this.writes].filter(([, scope]) => scope === conversationId).map(([pending]) => pending)); check();
      await clearRemote(); check();
      const jobs = [...this.jobs.values()].filter(job => job.conversationId === conversationId);
      for (const job of jobs) {
        await deleteRecord(job); check();
        if (this.jobs.get(job.id) === job) this.jobs.delete(job.id);
      }
    } finally { this.paused.delete(conversationId); this.update(); this.process(); }
  };
  discardWhere = (predicate: (value: unknown) => boolean) => {
    for (const job of this.jobs.values()) if (predicate(job)) { this.jobs.delete(job.id); void deleteRecord(job).catch(() => {}); }
    this.update();
  };
}

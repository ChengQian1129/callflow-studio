const STORE = 'records';

export const draftRecordPrefix = 'draft:';
export const writeRecordPrefix = 'write:';

const open = (scope: string) => new Promise<IDBDatabase>((resolve, reject) => {
  if (typeof indexedDB === 'undefined') { reject(new Error('Large Case storage is unavailable.')); return; }
  const request = indexedDB.open(`callflow.studio.largeRecords.v1.${scope}`, 1);
  let blocked = false;
  request.onupgradeneeded = () => request.result.createObjectStore(STORE);
  request.onsuccess = () => { if (blocked) request.result.close(); else resolve(request.result); };
  request.onerror = () => reject(request.error);
  request.onblocked = () => { blocked = true; reject(new Error('Large Case storage is blocked.')); };
});

async function transact<T>(scope: string, mode: IDBTransactionMode, action: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const database = await open(scope);
  try {
    return await new Promise<T>((resolve, reject) => {
      const transaction = database.transaction(STORE, mode);
      transaction.onabort = () => reject(transaction.error ?? new Error('Could not preserve the Case locally.'));
      const request = action(transaction.objectStore(STORE));
      transaction.oncomplete = () => resolve(request.result);
    });
  } finally { database.close(); }
}

export const largeCaseStorage = (scope: string) => ({
  read: (key: string): Promise<string | undefined> => transact(scope, 'readonly', store => store.get(key)),
  add: async (key: string, value: string) => { await transact(scope, 'readwrite', store => store.add(value, key)); },
  write: async (key: string, value: string) => { await transact(scope, 'readwrite', store => store.put(value, key)); },
  remove: (key: string) => transact(scope, 'readwrite', store => store.delete(key)),
  keys: async (prefix: string) => (await transact(scope, 'readonly', store => store.getAllKeys()))
    .filter((key): key is string => typeof key === 'string' && key.startsWith(prefix)),
});

export const preferLargeCaseStorage = (text: string) => text.length > 1024 * 1024;
export const isStorageQuotaError = (error: unknown) => error instanceof DOMException && error.name === 'QuotaExceededError';

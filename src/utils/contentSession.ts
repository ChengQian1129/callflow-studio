const SOURCE_KEYS = new Set(['source_object_id', 'sourceObjectId', 'source_member_sha256',
  'sourceCaseRefs', 'source_case_refs', 'trainingCase', 'trainingScope', 'training_scope',
  'vendor_operations', 'material_scope', 'ericsson_restricted']);

export function isSourceBound(value: unknown): boolean {
  if (typeof value === 'string') {
    try { return isSourceBound(JSON.parse(value)); } catch { return false; }
  }
  if (Array.isArray(value)) return value.some(isSourceBound);
  if (!value || typeof value !== 'object') return false;
  const entry = value as Record<string, unknown>;
  if (entry.classification === 'ericsson_restricted' || entry.classification === 'unreviewed') return true;
  return Object.entries(entry).some(([key, child]) => SOURCE_KEYS.has(key) && Boolean(child)
    || isSourceBound(child));
}

const sourceCaches = new Set<() => void>();
export function registerSourceCache(cleanup: () => void) {
  sourceCaches.add(cleanup);
  return () => { sourceCaches.delete(cleanup); };
}

/** Remove only persisted records with explicit source lineage; keep workbench preferences and ordinary drafts. */
export function clearSourceStorage() {
  for (const cleanup of sourceCaches) cleanup();
  if (typeof window === 'undefined') return;
  for (const storage of [localStorage, sessionStorage]) {
    for (const key of Object.keys(storage)) {
      const raw = storage.getItem(key);
      if (!raw) continue;
      try {
        const parsed: unknown = JSON.parse(raw);
        if (!isSourceBound(parsed)) continue;
        // These stores contain independent records. Remove the restricted
        // record, not the ordinary sessions/shelf items alongside it.
        if (key === 'fw1126.aiChat.sessions.v1' && parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const ordinary = Object.fromEntries(Object.entries(parsed).filter(([, item]) => !isSourceBound(item)));
          storage.setItem(key, JSON.stringify(ordinary));
        } else if (key === 'fw1126.procedureShelf.v1' && Array.isArray(parsed)) {
          storage.setItem(key, JSON.stringify(parsed.filter(item => !isSourceBound(item))));
        } else storage.removeItem(key);
      } catch { /* Preserve unrelated or malformed user state for recovery. */ }
    }
  }
}

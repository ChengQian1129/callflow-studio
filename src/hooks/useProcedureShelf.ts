import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ProcedureShelfItem } from '../types/procedure';

const STORAGE_KEY = 'fw1126.procedureShelf.v1';
const MAX_ITEMS = 200;

const safeParseShelf = (raw: string | null): ProcedureShelfItem[] => {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item) => item && typeof item === 'object' && !Array.isArray(item))
      .map((item) => item as ProcedureShelfItem)
      .filter((item) => typeof item.id === 'string' && typeof item.title === 'string' && Array.isArray(item.steps));
  } catch {
    return [];
  }
};

export const useProcedureShelf = () => {
  const [items, setItems] = useState<ProcedureShelfItem[]>([]);
  const hasHydratedRef = useRef(false);
  const hydrateTimerRef = useRef<number | null>(null);

  useEffect(() => {
    if (typeof window === 'undefined' || hasHydratedRef.current) return;
    const run = () => {
      hydrateTimerRef.current = null;
      hasHydratedRef.current = true;
      setItems(safeParseShelf(window.localStorage.getItem(STORAGE_KEY)));
    };
    const ric: unknown = (window as unknown as { requestIdleCallback?: unknown }).requestIdleCallback;
    if (typeof ric === 'function') {
      hydrateTimerRef.current = (ric as (cb: () => void, opts?: { timeout?: number }) => number)(run, { timeout: 200 });
    } else {
      hydrateTimerRef.current = window.setTimeout(run, 0);
    }
    return () => {
      const timer = hydrateTimerRef.current;
      if (!timer) return;
      hydrateTimerRef.current = null;
      const cancelIdle: unknown = (window as unknown as { cancelIdleCallback?: unknown }).cancelIdleCallback;
      if (typeof cancelIdle === 'function') {
        (cancelIdle as (id: number) => void)(timer);
      } else {
        window.clearTimeout(timer);
      }
    };
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined' || !hasHydratedRef.current) return;
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(items.slice(0, MAX_ITEMS)));
    } catch {
      /* ignore */
    }
  }, [items]);

  const byId = useMemo(() => new Map(items.map((item) => [item.id, item])), [items]);

  const add = useCallback((item: ProcedureShelfItem) => {
    setItems((prev) => {
      const next = [item, ...prev.filter((existing) => existing.id !== item.id)];
      return next.slice(0, MAX_ITEMS);
    });
  }, []);

  const remove = useCallback((id: string) => {
    setItems((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const update = useCallback((id: string, patch: Partial<ProcedureShelfItem>) => {
    setItems((prev) =>
      prev.map((item) =>
        item.id === id
          ? {
              ...item,
              ...patch,
              updatedAt: new Date().toISOString(),
            }
          : item,
      ),
    );
  }, []);

  const clear = useCallback(() => setItems([]), []);

  return { items, byId, add, remove, update, clear };
};


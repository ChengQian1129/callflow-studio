import { useEffect, useMemo, useRef, useState } from 'react';
import type { ChatMessage } from '../types/chat';
import { isSourceBound, registerSourceCache } from '../utils/contentSession';
import { QueueRuntime, type PersistQueueJob, type QueueExport } from '../utils/chatPersistQueue';

export interface PersistQueueSnapshot {
  pending: number;
  running: number;
  waiting: number;
  error: number;
  total: number;
  lastError?: string;
}
interface ReliablePersistQueueOptions {
  ownerId: number | null;
  token: string | null;
  onSynced?: (messageId: string) => void;
}
export interface ReliablePersistQueueHandle {
  enqueueJob: (message: ChatMessage, conversationId?: string) => void;
  queueState: PersistQueueSnapshot;
  forceFlush: () => void;
  getJobById: (messageId: string) => PersistQueueJob | undefined;
  exportJobs: (limit?: number) => QueueExport[];
  acknowledgeJobs: (jobs: QueueExport[]) => Promise<void>;
  getAuthToken: () => string | null;
  whenReady?: () => Promise<void>;
  clearConversation: (conversationId: string, clearRemote: () => Promise<void>) => Promise<void>;
}
export const defaultQueueSnapshot: PersistQueueSnapshot = {
  pending: 0, running: 0, waiting: 0, error: 0, total: 0,
};
export const useReliablePersistQueue = ({ ownerId, token, onSynced }: ReliablePersistQueueOptions): ReliablePersistQueueHandle => {
  const current = useRef<QueueRuntime | null>(null);
  const synced = useRef(onSynced);
  synced.current = onSynced;
  const [snapshot, setSnapshot] = useState<{ runtime: QueueRuntime; value: PersistQueueSnapshot } | null>(null);
  const runtime = useMemo(() => {
    const instance: QueueRuntime = new QueueRuntime(ownerId, token, (): boolean => current.current === instance,
      value => setSnapshot({ runtime: instance, value }), id => synced.current?.(id));
    return instance;
  }, [ownerId, token]);
  // Invalidate old handles before passive cleanup or a late response.
  current.current = runtime;
  useEffect(() => {
    runtime.start();
    const unregister = registerSourceCache(() => runtime.discardWhere(isSourceBound));
    return () => { runtime.stop(); unregister(); };
  }, [runtime]);
  return {
    queueState: snapshot?.runtime === runtime ? snapshot.value : defaultQueueSnapshot,
    enqueueJob: runtime.enqueueJob, forceFlush: runtime.forceFlush,
    getJobById: runtime.getJobById, exportJobs: runtime.exportJobs,
    acknowledgeJobs: runtime.acknowledgeJobs, getAuthToken: runtime.getAuthToken,
    whenReady: runtime.whenReady,
    clearConversation: runtime.clearConversation,
  };
};

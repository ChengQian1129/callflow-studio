import type { ChatMessage, TaskHint } from '../../types/chat';
import type { AssistantIntent } from '../../types/ai';
import { isSourceBound, registerSourceCache } from '../../utils/contentSession';
import { createWelcomeMessage } from './chatSession';

export type StoredChatSession = { messages: ChatMessage[]; taskHint?: TaskHint; lastIntent?: AssistantIntent | null };
const memory = new Map<string, StoredChatSession>();
registerSourceCache(() => { for (const [key, value] of memory) if (isSourceBound(value)) memory.delete(key); });
export const chatOwnerScope = (ownerId: number | null) => ownerId === null ? 'anonymous' : `user-${ownerId}`;
const isHint = (value: unknown): value is TaskHint => ['auto', 'generation', 'troubleshooting', 'clarification'].includes(String(value));

/** No ownerless legacy store is read, migrated or deleted by this path. */
export function createChatSessionStore(ownerId: number | null) {
  const scope = chatOwnerScope(ownerId);
  const sessionKey = (id: string) => `callflow.aiChat.session.v2.${scope}.${encodeURIComponent(id)}`;
  const hintKey = (id: string) => `callflow.aiChat.hint.v2.${scope}.${encodeURIComponent(id)}`;
  const getMemoryChatSession = (id: string) => memory.get(sessionKey(id)) ?? null;
  const persistMemoryChatSession = (id: string, value: StoredChatSession | null) => {
    if (!id) return;
    if (value) memory.set(sessionKey(id), value); else memory.delete(sessionKey(id));
  };
  const loadTaskHintPreference = (id: string): TaskHint | null => {
    try { const value = localStorage.getItem(hintKey(id)); return isHint(value) ? value : null; } catch { return null; }
  };
  const persistTaskHintPreference = (id: string, hint: TaskHint) => {
    try { if (id) localStorage.setItem(hintKey(id), hint); } catch { /* Preference only. */ }
  };
  const loadStoredChatSession = (id: string): StoredChatSession | null => {
    try {
      const record = JSON.parse(localStorage.getItem(sessionKey(id)) || 'null');
      if (record?.ownerScope !== scope || record.conversationId !== id || !Array.isArray(record.session?.messages)) return null;
      return record.session;
    } catch { return null; }
  };
  const persistChatSession = (id: string, messages: ChatMessage[], taskHint: TaskHint, lastIntent: AssistantIntent | null) => {
    if (!id) return;
    const session = { messages, taskHint, lastIntent };
    persistMemoryChatSession(id, session);
    if (isSourceBound(session)) {
      try { localStorage.removeItem(sessionKey(id)); } catch { /* Memory only. */ }
      return;
    }
    try { localStorage.setItem(sessionKey(id), JSON.stringify({ ownerScope: scope, conversationId: id, session })); }
    catch { /* Existing anonymous recovery is best effort; the editable transcript remains. */ }
  };
  const clearStoredChatSession = (id: string) => {
    persistMemoryChatSession(id, null);
    try { localStorage.removeItem(sessionKey(id)); } catch { /* Keep other sessions. */ }
  };
  const buildInitialSessionSnapshot = (id: string, local: boolean): StoredChatSession => getMemoryChatSession(id)
    ?? (local ? loadStoredChatSession(id) : null)
    ?? { messages: [createWelcomeMessage(id)], taskHint: loadTaskHintPreference(id) ?? 'auto', lastIntent: null };
  return { getMemoryChatSession, persistMemoryChatSession, loadTaskHintPreference, persistTaskHintPreference,
    loadStoredChatSession, persistChatSession, clearStoredChatSession, buildInitialSessionSnapshot };
}

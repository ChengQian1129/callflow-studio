import type { ChatMessage } from '../../types/chat';
import type { PreviewSelection } from '../../types/ai';
import type { TestStep } from '../../types/ie';

const normalizeScopeValue = (value: string): string => value.trim().replace(/\s+/g, ' ').toLocaleLowerCase();

const hasExactScopeLine = (source: string | undefined, labels: string[], expected: string): boolean => {
  if (!source) return false;
  const normalizedExpected = normalizeScopeValue(expected);
  return source.split(/\r?\n/).some((line) => {
    const separator = line.indexOf(':');
    if (separator < 0 || !labels.includes(line.slice(0, separator).trim().toLocaleLowerCase())) return false;
    return normalizeScopeValue(line.slice(separator + 1)) === normalizedExpected;
  });
};

export const isMessageInCaseScope = (
  message: Pick<ChatMessage, 'sessionSummary' | 'contextSnapshot'>,
  caseId?: number | null,
  caseName?: string,
): boolean => {
  const sources = [message.sessionSummary, message.contextSnapshot];
  if (caseId !== null && caseId !== undefined) {
    const expectedId = String(caseId);
    return sources.some((source) => hasExactScopeLine(source, ['case id'], expectedId));
  }

  const expectedName = caseName?.trim() || 'Untitled case';
  return sources.some((source) => hasExactScopeLine(source, ['case name', 'name'], expectedName));
};

export const isSelectionInSequence = (
  selection: PreviewSelection | null | undefined,
  sequence: TestStep[],
): boolean => {
  if (!selection?.items.length || selection.source !== 'workspace') return false;
  // Selection indices are message ordinals in both AI preview and MainContent.
  const messages = sequence.filter((step) => step.type === 'message');
  const matchesMessage = (reference: { index?: number; stepUid?: string; messageId?: string }): boolean => {
    const step = reference.stepUid
      ? messages.find((candidate) => candidate.id === reference.stepUid)
      : Number.isInteger(reference.index) ? messages[reference.index as number] : undefined;
    if (step?.type === 'message') {
      return (!reference.stepUid || step.id === reference.stepUid) &&
        (!reference.messageId || step.messageId === reference.messageId || step.id === reference.messageId);
    }
    if (!reference.stepUid) return false;
    return sequence.some((candidate) =>
      candidate.type === 'message' && candidate.id === reference.stepUid &&
      (!reference.messageId || candidate.messageId === reference.messageId || candidate.id === reference.messageId),
    );
  };

  return selection.items.every((item) => {
    if (item.source !== 'workspace') return false;
    if (item.kind === 'ie_trace') {
      return item.occurrences.length > 0 && item.occurrences.every((occurrence) => matchesMessage(occurrence));
    }
    return matchesMessage(item);
  });
};

export const createWelcomeMessage = (conversationId?: string): ChatMessage => ({
  id: conversationId ? `welcome-${conversationId}` : 'welcome',
  role: 'assistant',
  content: 'Ask about this signaling flow, a message, or an IE. I can explain linked Truth where available and point you back to the matching Preview step.',
  timestamp: Date.now(),
  conversationId,
});

export const stampConversationId = (message: ChatMessage, conversationId: string): ChatMessage => {
  if (!conversationId || message.conversationId === conversationId) {
    return message;
  }
  return { ...message, conversationId };
};

export const stampMessagesWithConversation = (messages: ChatMessage[], conversationId: string): ChatMessage[] => {
  if (!conversationId) return messages;
  return messages.map((msg) => stampConversationId(msg, conversationId));
};


/** Resolve the question belonging to a clicked answer, never a later selection or question. */
export function findClarificationQuestion(history: ChatMessage[], answerId: string): ChatMessage | null {
  const answerIndex = history.findIndex(message => message.id === answerId && message.role === 'assistant');
  for (let index = answerIndex - 1; index >= 0; index -= 1) {
    if (history[index].role === 'user') return history[index];
  }
  return null;
}

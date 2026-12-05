import type { MessageStep } from '../types/ie';

/** Editor and capture identities are not Truth library definitions. */
export function messageDetailRequestId(step: Pick<MessageStep, 'id' | 'messageId' | 'procedureInstanceId' | 'capture'>): string {
  if (step.messageId?.trim()) return step.messageId.trim();
  return step.procedureInstanceId || step.capture ? '' : String(step.id || '').trim();
}

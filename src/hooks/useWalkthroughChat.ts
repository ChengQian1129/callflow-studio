import { useLayoutEffect, useRef, useState } from 'react';
import { consumeSSEBuffer } from '../utils/sse';
import { readWalkthroughs } from '../utils/walkthrough';
import type { Walkthrough, WalkthroughBinding } from '../utils/walkthrough';

export type GuidedRoute = { guideId: string; stepIds: string[]; activeStepId: string; inspectField: boolean;
  draft?: Walkthrough; draftToken?: string };
export type ReadingChatContext = WalkthroughBinding & {
  page?: { guideId: string; stepId: string };
  focusedMessageId?: string;
  focusLabel?: string;
  draftToken?: string;
};
type Turn = { id: string; role: 'user' | 'assistant'; text: string; route?: GuidedRoute; routeUnavailable?: boolean };
export type ReadingChat = ReturnType<typeof useWalkthroughChat>;
const stoppedByReader = Symbol('Walkthrough response stopped by reader');
const unreadableReply = 'Could not read the Case assistant’s answer. Try sending the question again.';
const failedReply = 'Could not get an answer from the Case assistant.';

async function readWalkthroughReply(response: Response) {
  const reader = response.ok && response.headers.get('Content-Type')?.includes('text/event-stream')
    ? response.body?.getReader() : undefined;
  if (!reader) {
    const answer = await response.json().catch(() => undefined);
    if (!response.ok) {
      throw new Error(typeof answer?.message === 'string' && answer.message.trim() ? answer.message : failedReply);
    }
    return answer;
  }
  const decoder = new TextDecoder();
  let buffer = '';
  let terminal: unknown;
  let terminalError: Error | undefined;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (terminal !== undefined || terminalError) continue;
      const parsed = consumeSSEBuffer(buffer + decoder.decode(value, { stream: true }));
      buffer = parsed.buffer;
      for (const event of parsed.events) {
        if (event.event !== 'result' && event.event !== 'error') continue;
        try {
          const payload = JSON.parse(event.data);
          if (event.event === 'result') terminal = payload;
          else terminalError = new Error(typeof payload?.message === 'string' && payload.message.trim() ? payload.message : failedReply);
        } catch { terminalError = new Error(unreadableReply); }
        break;
      }
    }
  } finally {
    reader.releaseLock();
  }
  if (terminalError) throw terminalError;
  return terminal;
}

function readGuidedRoute(value: unknown): GuidedRoute | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const { guideId, stepIds, activeStepId, inspectField, draft, draftToken } = value as Record<string, unknown>;
  if (typeof guideId !== 'string' || !guideId.trim() || typeof activeStepId !== 'string'
    || typeof inspectField !== 'boolean' || !Array.isArray(stepIds) || !stepIds.length
    || !stepIds.every(id => typeof id === 'string' && id.trim())
    || new Set(stepIds).size !== stepIds.length || !stepIds.includes(activeStepId)) return;
  if (draft === undefined && draftToken === undefined) return { guideId, stepIds, activeStepId, inspectField };
  const guide = readWalkthroughs([draft])?.[0];
  if (typeof draftToken !== 'string' || !draftToken.trim() || !guide || guide.id !== guideId
    || stepIds.some(id => !guide.steps.some(step => step.id === id))) return;
  return { guideId, stepIds, activeStepId, inspectField, draft: guide, draftToken };
}

export function useWalkthroughChat(token: string | null | undefined, scope?: ReadingChatContext) {
  const scopeKey = JSON.stringify([scope?.caseId, scope?.revision, scope?.recordingId, token]);
  const [thread, setThread] = useState<{ key: string; id: string; turns: Turn[] }>();
  const [pending, setPending] = useState<string>();
  const [failure, setFailure] = useState<{ key: string; text: string }>();
  const request = useRef<{ controller: AbortController; turnId: string }>();
  useLayoutEffect(() => () => {
    const active = request.current;
    if (!active) return;
    request.current = undefined;
    active.controller.abort();
    setPending(undefined);
    setThread(current => current?.turns.at(-1)?.id === active.turnId
      ? { ...current, turns: current.turns.slice(0, -1) }
      : current);
  }, [scopeKey]);
  const turns = thread?.key === scopeKey ? thread.turns : [];
  const stop = () => request.current?.controller.abort(stoppedByReader);
  const send = async (text: string, onRoute?: (route: GuidedRoute) => void) => {
    const question = text.trim();
    if (!token || !scope || !question || request.current) return 'cancelled';
    const id = crypto.randomUUID();
    const conversation = thread?.key === scopeKey ? thread.id : crypto.randomUUID();
    const history: Turn[] = [...turns, { id, role: 'user', text: question }];
    const controller = new AbortController();
    request.current = { controller, turnId: id };
    setThread({ key: scopeKey, id: conversation, turns: history });
    setPending(scopeKey);
    setFailure(undefined);
    try {
      const { focusLabel, ...walkthroughContext } = scope;
      const response = await fetch('/api/ai/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
        body: JSON.stringify({ conversationId: conversation, requestId: id, chat_mode: 'read_only_qa', stream: true,
          walkthroughContext, messages: [{ role: 'user', content: question }] }),
        signal: controller.signal,
      });
      const answer = await readWalkthroughReply(response) as { natural_language?: unknown; walkthrough?: unknown;
        walkthroughUnavailable?: unknown } | undefined;
      controller.signal.throwIfAborted();
      if (typeof answer?.natural_language !== 'string' || !answer.natural_language.trim()) {
        throw new Error(unreadableReply);
      }
      const route = readGuidedRoute(answer.walkthrough);
      setThread({ key: scopeKey, id: conversation, turns: [...history,
        { id: id + '-answer', role: 'assistant', text: answer.natural_language, route,
          routeUnavailable: answer.walkthroughUnavailable === true || (answer.walkthrough != null && !route) }] });
      if (route) onRoute?.(route);
      return 'sent';
    } catch (error) {
      const stopped = controller.signal.reason === stoppedByReader;
      if (controller.signal.aborted && !stopped) return 'cancelled';
      setThread(current => current?.turns.at(-1)?.id === id
        ? { ...current, turns: current.turns.slice(0, -1) } : current);
      if (stopped) return 'stopped';
      setFailure({ key: scopeKey,
        text: error instanceof Error ? error.message : 'Could not get an answer.' });
      return 'failed';
    } finally {
      if (request.current?.controller === controller) {
        request.current = undefined;
        setPending(undefined);
      }
    }
  };
  return { scope, scopeKey, turns, send, stop, available: Boolean(token && scope), pending: pending === scopeKey,
    error: failure?.key === scopeKey ? failure.text : undefined };
}

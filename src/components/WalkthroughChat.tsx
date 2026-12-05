import { ArrowRight, MessageCircle, Send, Square, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import type { GuidedRoute, ReadingChat } from '../hooks/useWalkthroughChat';

export function asksToNavigate(question: string) {
  const command = question.trim().replace(/^(?:please\s+|请\s*)/i, '');
  if (/^(?:open\b|go to\b|continue\b|next(?: step)?[.!?]?\s*$|take me to\b|打开|继续|下一步|跳到)/i.test(command)) return true;
  return /^(?:show(?: me)?\s+(?:(?:the|this|that)\s+)?(?:(?:first|last|next|previous|current)\s+)?(?:step|frame|message|packet|field|note|evidence)\b|(?:带我看|直接看)(?:这条|该条|当前|下一个|上一个|第\S+)?(?:步骤|报文|消息|帧|字段|证据|注释))/i.test(command);
}

export default function WalkthroughChat({ chat, recordingLabel, onRoute, onClose, inPreview,
  recordings, onRecordingChange }: {
  chat: ReadingChat;
  recordingLabel?: string;
  onRoute: (route: GuidedRoute) => void;
  onClose?: () => void;
  inPreview?: boolean;
  recordings?: readonly { id: string; label: string }[];
  onRecordingChange?: (id: string) => void;
}) {
  const [composer, setComposer] = useState<{ scopeKey: string; text: string }>();
  const draft = composer?.scopeKey === chat.scopeKey ? composer.text : '';
  const historyEnd = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const parent = historyEnd.current?.parentElement;
    if (parent) parent.scrollTop = parent.scrollHeight;
  }, [chat.turns.length, chat.pending]);
  return <section aria-label="Case conversation" className="flex h-full min-h-0 w-full flex-col bg-white">
    <header className="flex min-h-10 shrink-0 items-center gap-2 border-b border-slate-200 px-3 py-1">
      <MessageCircle size={16} className="shrink-0 text-blue-700" aria-hidden="true" />
      <h2 className="shrink-0 text-sm font-semibold text-slate-900">Ask AI</h2>
      {recordings && recordings.length > 1 && !inPreview
        ? <select aria-label="Conversation recording" className="min-w-0 truncate rounded border border-slate-200 px-1 py-1 text-xs"
            value={chat.scope?.recordingId ?? ''} onChange={event => onRecordingChange?.(event.target.value)}>
            {recordings.map(recording => <option key={recording.id} value={recording.id}>{recording.label}</option>)}
          </select>
        : recordingLabel && <span className="truncate text-xs text-slate-600" title={recordingLabel}>{recordingLabel}</span>}
      {onClose && <button type="button" className="ml-auto grid size-8 shrink-0 place-items-center rounded hover:bg-slate-100"
        aria-label="Close AI conversation" onClick={onClose}><X size={16} /></button>}
    </header>
    <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-3 py-2 text-sm" role="log" aria-label="Conversation messages">
      {chat.turns.map(turn => <article key={turn.id} className={turn.role === 'user' ? 'ml-auto max-w-[92%] rounded-md bg-blue-50 px-2.5 py-1.5' : 'mr-auto max-w-prose'}>
        <p className="text-xs font-semibold text-slate-600">{turn.role === 'user' ? 'You' : 'AI'}</p>
        {turn.role === 'user' ? <p className="whitespace-pre-wrap break-words">{turn.text}</p>
          : <div className="prose prose-sm max-w-none break-words prose-p:my-1"><ReactMarkdown allowedElements={['p', 'ul', 'ol', 'li', 'strong', 'em', 'code', 'pre', 'blockquote']} unwrapDisallowed>{turn.text}</ReactMarkdown></div>}
        {turn.route && <button type="button" onClick={() => onRoute(turn.route!)}
          className="mt-1 inline-flex min-h-8 items-center gap-1 rounded border border-blue-200 px-2 text-xs font-semibold text-blue-800 hover:bg-blue-50">
          {turn.route.draft ? 'Open walkthrough draft' : inPreview ? 'Show in walkthrough' : 'Follow in Preview'} <ArrowRight size={14} aria-hidden="true" />
        </button>}
        {turn.routeUnavailable && <p role="status" className="mt-1 text-xs text-slate-600">Some walkthrough evidence could not be verified.</p>}
      </article>)}
      {chat.pending && <p role="status" className="text-xs text-slate-600">Reading the recording…</p>}
      {chat.error && <p role="alert" className="text-xs text-red-700">{chat.error}</p>}
      {!chat.available && !chat.pending && <p className="text-xs text-slate-600">
        {chat.scope ? 'Sign in to ask about this recording.' : 'Choose a recording to ask about.'}
      </p>}
      <div ref={historyEnd} />
    </div>
    <form className="shrink-0 border-t border-slate-200 px-3 py-2" onSubmit={event => {
      event.preventDefault();
      const question = draft;
      if (!chat.available || chat.pending || !question.trim()) return;
      const submitted = { scopeKey: chat.scopeKey, text: '' };
      setComposer(submitted);
      void chat.send(question, inPreview && asksToNavigate(question) ? onRoute : undefined).then(result => {
        if (result === 'failed' || result === 'stopped') setComposer(current => current === submitted
          ? { ...submitted, text: question } : current);
      });
    }}>
      {chat.scope?.focusLabel && <p className="mb-1 truncate text-xs text-slate-600" title={chat.scope.focusLabel}>{chat.scope.focusLabel}</p>}
      <div className="flex gap-2">
        <input aria-label="Ask about this recording" value={draft}
          onChange={event => setComposer({ scopeKey: chat.scopeKey, text: event.target.value })}
          maxLength={3000} disabled={!chat.available || chat.pending}
          placeholder="Ask about this recording"
          className="min-h-9 min-w-0 flex-1 rounded border border-slate-300 px-2 text-sm focus:border-blue-600 focus:outline-none" />
        <button type={chat.pending ? 'button' : 'submit'} disabled={!chat.pending && (!chat.available || !draft.trim())}
          aria-label={chat.pending ? 'Stop generating' : 'Send question'} title={chat.pending ? 'Stop generating' : 'Send question'}
          onClick={chat.pending ? event => { event.preventDefault(); chat.stop(); } : undefined}
          className="grid size-9 shrink-0 place-items-center rounded bg-blue-700 text-white hover:bg-blue-800 disabled:opacity-50">
          {chat.pending ? <Square size={15} aria-hidden="true" /> : <Send size={15} aria-hidden="true" />}
        </button>
      </div>
    </form>
  </section>;
}

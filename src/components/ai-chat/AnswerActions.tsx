import { useState } from 'react';
import { Check, Copy, Pencil } from 'lucide-react';

export default function AnswerActions({ content, onEditQuestion }: { content: string; onEditQuestion?: () => void }) {
  const [status, setStatus] = useState<'idle' | 'copied' | 'failed'>('idle');
  const copyAnswer = async () => {
    try {
      await navigator.clipboard.writeText(content);
      setStatus('copied');
    } catch {
      setStatus('failed');
    }
  };
  return <div className="ai-answer-actions">
    <button type="button" onClick={copyAnswer}>{status === 'copied' ? <Check size={13} /> : <Copy size={13} />} {status === 'copied' ? 'Copied' : 'Copy answer'}</button>
    {onEditQuestion && <button type="button" onClick={onEditQuestion}><Pencil size={13} /> Edit question</button>}
    <span role="status">{status === 'failed' ? 'Copy unavailable. Select and copy the answer text.' : status === 'copied' ? 'Answer copied.' : ''}</span>
  </div>;
}

import { ArrowUpRight } from 'lucide-react';

export default function ConversationIntro({ hasCase, selectionTitle, onChooseQuestion, onOpenPreview }: {
  hasCase: boolean;
  selectionTitle?: string;
  onChooseQuestion: (question: string) => void;
  onOpenPreview?: () => void;
}) {
  const questions = [
    { label: 'Walk through the flow', detail: 'Understand the stages and why each message is exchanged.', prompt: 'Explain this end-to-end signaling flow in stages. Reference the relevant steps and distinguish case evidence from general protocol knowledge.' },
    { label: selectionTitle ? 'Explain the selected message or IE' : 'Understand a message', detail: selectionTitle || 'Choose a message in Preview, then ask about its role and IEs.', prompt: selectionTitle ? 'Explain the selected message or IE, its role in this flow, and the available linked Truth.' : 'Help me understand the key messages in this flow. Point me to the relevant Preview steps.' },
    { label: 'Check the supporting Truth', detail: 'See what is linked, what it supports, and what is still unknown.', prompt: 'What Truth is linked to this case? Explain what it supports and identify gaps without assuming missing evidence.' },
  ];
  return (
    <section className="ai-conversation-intro" aria-labelledby="ai-intro-title">
      <p className="ai-eyebrow">Explore · Understand · Verify</p>
      <h2 id="ai-intro-title">Make sense of<br className="hidden sm:block" /> the signaling flow.</h2>
      <p className="ai-intro-description">Ask in English. Explore the case, follow a message, or understand an IE — with references back to Preview and linked Truth.</p>
      {hasCase ? (
        <div className="ai-question-list" aria-label="Suggested questions">
          {questions.map((question, index) => (
            <button key={question.label} type="button" onClick={() => onChooseQuestion(question.prompt)}>
              <span className="ai-question-number" aria-hidden="true">0{index + 1}</span>
              <span className="min-w-0 flex-1"><strong>{question.label}</strong><span>{question.detail}</span></span>
              <ArrowUpRight size={17} aria-hidden="true" />
            </button>
          ))}
        </div>
      ) : (
        <div className="ai-no-case">
          <p>No case is open yet.</p>
          <span>Open a saved flow from the top bar. Its messages and linked Truth become the context for your questions.</span>
          {onOpenPreview && <button type="button" onClick={onOpenPreview}>Go to Preview <ArrowUpRight size={15} aria-hidden="true" /></button>}
        </div>
      )}
    </section>
  );
}

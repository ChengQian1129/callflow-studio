import { useContext, useId, useState } from 'react';
import { TruthReadingContext } from './TruthReadingContext';
import ReactMarkdown from 'react-markdown';
import { ChevronRight, MessageSquare } from 'lucide-react';
import type { MessageStep } from '../types/ie';
import { linkifySpec, REMARK_PLUGINS, resolveSpecReference } from '../utils/markdown';
import SpecReferenceLink from './SpecReferenceLink';
import TruthFactClaims from './TruthFactClaims';
import { renderableTruthClaims } from '../utils/truthFacts';
import './message-documentation.css';

// Keep the same message-reading structure for library and captured messages.
export default function MessageDocumentation({ message, onOpenSpec, collapsed = false, sourceNote, secondaryCollapsed = false }: {
  message: Pick<MessageStep, 'summary' | 'steps' | 'description' | 'primary_ref' | 'messageFacts'>;
  onOpenSpec?: (url: string) => void;
  collapsed?: boolean;
  sourceNote?: string;
  secondaryCollapsed?: boolean;
}) {
  const [expanded, setExpanded] = useState(!collapsed);
  const contentId = useId();
  const reading = useContext(TruthReadingContext);
  const reference = resolveSpecReference(message.primary_ref);
  const hasFactContract = message.messageFacts?.truth_contract_version === '1.1';
  const factClaims = hasFactContract ? renderableTruthClaims(message.messageFacts?.claims) : [];
  const collapseSecondary = secondaryCollapsed && Boolean(message.summary);
  if (!(message.summary || message.steps || message.description || message.messageFacts || reference)) return null;
  const text = (value: string) => value.replace(/\\n/g, '\n')
    .replace(/:contentReference\[.*?\]\{.*?\}|:contentReference\[.*?\]/g, '');

  return <section aria-label="Message documentation" className={`message-documentation${collapsed && !expanded ? ' message-documentation-collapsed' : ''}`}>
    <header className="message-documentation-heading">
      <h3>{collapsed ? <button
        ref={reading && reading.messageId === message.messageFacts?.message_id ? reading.messageButton : undefined}
        type="button"
        aria-expanded={expanded}
        aria-controls={contentId}
        onClick={() => setExpanded(value => !value)}
        className="inline-flex items-center gap-2 rounded text-left hover:text-slate-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/30"
        title={expanded ? 'Collapse message documentation' : 'Expand message documentation'}
      ><MessageSquare aria-hidden="true" />Message documentation<ChevronRight aria-hidden="true" className={`transition-transform ${expanded ? 'rotate-90' : ''}`} /></button> : <><MessageSquare aria-hidden="true" />Message documentation</>}</h3>
      {reference && <SpecReferenceLink reference={reference} onOpen={onOpenSpec} compact />}
    </header>
    <div id={contentId} hidden={collapsed && !expanded}>
    {sourceNote && <p className="mb-3 text-xs text-slate-500">{sourceNote}</p>}
    {hasFactContract && <TruthFactClaims claims={factClaims} subject={message.messageFacts?.message_id} onOpenSpec={onOpenSpec} className="message-truth-fact-claims" />}
    {hasFactContract && !factClaims.length && <p className="text-xs text-slate-500">No message explanation is available.</p>}
    {!hasFactContract && message.summary && <div className="message-documentation-section">
      <h4>Overview</h4>
      <p className="message-documentation-summary">{text(message.summary)}</p>
    </div>}
    {!hasFactContract && collapseSecondary && (message.steps || message.description) && <details className="message-documentation-secondary">
      <summary>Procedure &amp; message details</summary>
      <SecondaryDocumentation message={message} onOpenSpec={onOpenSpec} text={text} />
    </details>}
    {!hasFactContract && !collapseSecondary && <SecondaryDocumentation message={message} onOpenSpec={onOpenSpec} text={text} />}
    </div>
  </section>;
}

function SecondaryDocumentation({ message, onOpenSpec, text }: {
  message: Pick<MessageStep, 'steps' | 'description'>;
  onOpenSpec?: (url: string) => void;
  text: (value: string) => string;
}) {
  return <>{message.steps && <div className="message-documentation-section">
      <h4>Flow steps</h4>
      <div className="message-documentation-steps">{text(message.steps)}</div>
    </div>}
    {message.description && <div className="message-documentation-section">
      <h4>Details</h4>
      <div className="message-documentation-prose">
        <ReactMarkdown remarkPlugins={REMARK_PLUGINS} components={{
          a: ({ href, children }) => <a href={href} onClick={event => {
            if (onOpenSpec && href && (href.includes('spec_viewer.html') || href.includes('ts=') || /\/specs\/.*\.pdf(?:[#?]|$)/i.test(href))) {
              event.preventDefault();
              onOpenSpec(href);
            }
          }}>{children}</a>,
        }}>{linkifySpec(text(message.description))}</ReactMarkdown>
      </div>
    </div>}
  </>;
}

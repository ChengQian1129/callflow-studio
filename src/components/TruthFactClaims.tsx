import { useContext } from 'react';
import type { TruthFactClaim } from '../types/ie';
import { coversClaims, TruthReadingContext } from './TruthReadingContext';
import { renderableTruthClaims, truthFactReferences, truthFactValueText } from '../utils/truthFacts';
import SpecReferenceLink from './SpecReferenceLink';

export default function TruthFactClaims({ claims, onOpenSpec, className, subject }: {
  claims: unknown;
  subject?: string;
  onOpenSpec?: (url: string) => void;
  className?: string;
}) {
  const reading = useContext(TruthReadingContext);
  const renderable = renderableTruthClaims(claims);
  if (!renderable.length) return null;
  const layout = subject && reading?.layouts[subject];
  const grouped = layout && coversClaims(layout, renderable.map(claim => claim.claim_id));
  function paragraph(claim: TruthFactClaim) {
      const value = truthFactValueText(claim.value);
      if (!value) return null;
      const references = truthFactReferences(claim.evidence);
      const links = references.map(reference => <SpecReferenceLink
          key={reference.key}
          reference={reference}
          onOpen={onOpenSpec}
          compact
          className="ml-2 align-baseline text-xs"
        />);
      if (!grouped) return <p key={claim.claim_id} data-claim-id={claim.claim_id} className="truth-fact-claim"><span>{value}</span>{links}</p>;
      return <div key={claim.claim_id} data-claim-id={claim.claim_id} className="truth-fact-claim">
        <p>{value}</p>
        <details className="mt-1 text-xs">
          <summary className="cursor-pointer text-slate-600 focus-visible:ring-2">Sources ({references.length})</summary>
          {links}
        </details>
      </div>;
  }
  if (!layout || !grouped) return <div className={className}>{renderable.map(paragraph)}</div>;
  const byId = new Map(renderable.map(claim => [claim.claim_id, claim]));
  return <div className={className}>
    {layout.lead.map(id => paragraph(byId.get(id)!))}
    {layout.sections.map(section => <details key={section.claims[0]} className="border-t border-slate-200 pt-2">
      <summary className="cursor-pointer font-medium text-slate-700 focus-visible:ring-2">{section.title}</summary>
      <div className="mt-2 grid gap-3">{section.claims.map(id => paragraph(byId.get(id)!))}</div>
    </details>)}
  </div>;
}

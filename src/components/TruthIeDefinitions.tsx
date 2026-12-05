import { useEffect, useId, useRef, useState } from 'react';
import { ChevronRight, Search } from 'lucide-react';
import type { IENode, PrimaryRef } from '../types/ie';
import { formatIeConstraint } from '../utils/ieExplanation';
import { resolveSpecReference } from '../utils/markdown';
import { IEExplanationPanel } from './ie-renderer/IERenderer';

const presenceNames: Record<string, string> = { M: 'Mandatory', C: 'Conditional', O: 'Optional' };
const presenceOf = (node: IENode) => node.presence || (node.mandatory ? 'M' : '');
const ordered = (nodes: IENode[]) => [...nodes].sort((a, b) => (a.definitionOrder ?? Infinity) - (b.definitionOrder ?? Infinity));
const constraintOf = (node: IENode) => node.description?.split(/\r?\n/).find(line => /^\s*\(\s*(?:format|len|enum|minimum|maximum|minLength|maxLength|pattern|minItems|maxItems)=/i.test(line));
const matches = (node: IENode, term: string): boolean => [node.label, node.definitionType, node.description, node.presenceCondition]
  .some(value => value?.toLowerCase().includes(term)) || (node.type === 'container' && node.children.some(child => matches(child, term)));

type DefinitionContext = { primaryRef?: PrimaryRef; term: string; onOpenSpec?: (url: string) => void };

function DefinitionRow({ node, primaryRef, term, onOpenSpec }: DefinitionContext & { node: IENode }) {
  const [expanded, setExpanded] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  const code = presenceOf(node);
  const open = expanded;
  useEffect(() => { setExpanded(Boolean(term)); }, [term]);
  const children = node.type === 'container' ? ordered(node.children.filter(child => !term || matches(child, term))) : [];
  const constraintParts = node.truthFacts ? [] : formatIeConstraint(constraintOf(node))?.split(' · ') || [];
  const format = constraintParts.find(part => part.startsWith('Format '))?.slice(7);
  const type = format && !/^\d+(?:\.\d+)+(?:[a-z])?$/i.test(format) ? format : node.definitionType;
  const constraint = constraintParts.filter(part => !part.startsWith('Format ')).join(' · ');
  const close = (restoreFocus?: boolean) => {
    setExpanded(false);
    if (restoreFocus) triggerRef.current?.focus({ preventScroll: true });
  };

  return <>
    <tr className={open ? 'truth-ie-row is-expanded' : 'truth-ie-row'}>
      <th scope="row">
        <button ref={triggerRef} type="button" className="truth-ie-trigger" aria-expanded={open} aria-controls={panelId}
          onClick={() => setExpanded(value => !value)} title={`View ${node.label} definition`}
          onKeyDown={event => { if (event.key === 'Escape' && open) { event.preventDefault(); close(true); } }}>
          <ChevronRight aria-hidden="true" size={14} className={open ? 'is-open' : ''} />
          <span>{node.displayLabel || node.label}</span>
          {node.type === 'container' && <span className="truth-ie-child-count">{node.children.length}</span>}
        </button>
      </th>
      <td className="truth-ie-presence"><span className={`truth-presence truth-presence--${code.toLowerCase() || 'unknown'}`}
        aria-label={presenceNames[code] || code || 'Presence not specified'} title={presenceNames[code] || 'Source presence not specified'}>{code || '—'}</span></td>
      <td className="truth-ie-type">
        <span>{type || (node.type === 'container' ? (node.isList ? 'List' : 'Structure') : 'Not specified')}</span>
        {constraint && <span className="truth-ie-constraint">{constraint}</span>}
      </td>
    </tr>
    {open && <tr className="truth-ie-expanded"><td colSpan={3}>
      <div id={panelId} className="truth-ie-detail">
        {(node.presenceCondition || node.occurs) && <dl className="truth-ie-qualifiers">
          {node.presenceCondition && <div><dt>Presence condition</dt><dd>{node.presenceCondition}</dd></div>}
          {node.occurs && <div><dt>Occurrences</dt><dd>{node.occurs}</dd></div>}
        </dl>}
        {(node.description || node.truthFacts || node.truthEvidence || node.ieDefinitionReference || node.ieDefinitionReferences?.length || primaryRef) ? <IEExplanationPanel
          id={`${panelId}-explanation`} label={node.label} description={node.description} paramOrigin={node.paramOrigin}
          truthFacts={node.truthFacts} truthEvidence={node.truthEvidence} ieDefinitionReference={node.ieDefinitionReference}
          ieDefinitionReferences={node.ieDefinitionReferences} specReference={resolveSpecReference(primaryRef)}
          anchorRef={triggerRef} onClose={close} onOpenSpec={onOpenSpec} inline indent={0}
        /> : <p className="truth-muted">No field explanation is available.</p>}
        {children.length > 0 && <div className="truth-ie-children"><DefinitionTable nodes={children} primaryRef={primaryRef} term={term} onOpenSpec={onOpenSpec} label={`${node.label} fields`} /></div>}
      </div>
    </td></tr>}
  </>;
}

function DefinitionTable({ nodes, primaryRef, term, onOpenSpec, label = 'IE definitions' }: DefinitionContext & { nodes: IENode[]; label?: string }) {
  return <table className="truth-ie-table">
    <caption className="sr-only">{label}</caption>
    <colgroup><col /><col className="truth-ie-presence-col" /><col className="truth-ie-type-col" /></colgroup>
    <thead><tr><th scope="col">Information element</th><th scope="col" title="Source presence code">Presence</th><th scope="col">Type / constraints</th></tr></thead>
    <tbody>{nodes.map(node => <DefinitionRow key={node.id} node={node} primaryRef={primaryRef} term={term} onOpenSpec={onOpenSpec} />)}</tbody>
  </table>;
}

export default function TruthIeDefinitions({ mandatoryIEs, optionalIEs, primaryRef, onOpenSpec }: { mandatoryIEs: IENode[]; optionalIEs: IENode[]; primaryRef?: PrimaryRef; onOpenSpec?: (url: string) => void }) {
  const [search, setSearch] = useState('');
  const nodes = ordered([...mandatoryIEs, ...optionalIEs]);
  const term = search.trim().toLowerCase();
  const visible = term ? nodes.filter(node => matches(node, term)) : nodes;
  const counts = nodes.reduce<Record<string, number>>((result, node) => {
    const code = presenceOf(node) || 'unspecified';
    result[code] = (result[code] || 0) + 1;
    return result;
  }, {});
  return <section className="truth-definitions" aria-label="IE definitions">
    <header className="truth-section-heading">
      <div><h3>IE definitions <span className="truth-count">{nodes.length}</span></h3>
        <p className="truth-presence-legend">{Object.entries(counts).map(([code, count]) => `${count} ${presenceNames[code]?.toLowerCase() || (code === 'unspecified' ? 'unspecified' : code)}`).join(' · ')}</p>
      </div>
      {nodes.length > 0 && <label className="truth-field-search"><Search aria-hidden="true" size={14} /><input aria-label="Find information element" placeholder="Find IE…" value={search} onChange={event => setSearch(event.target.value)} /></label>}
    </header>
    {visible.length ? <DefinitionTable nodes={visible} primaryRef={primaryRef} term={term} onOpenSpec={onOpenSpec} /> : <p className="truth-empty-inline">{nodes.length ? 'No IEs match this search.' : 'No IE definitions are available for this message.'}</p>}
  </section>;
}

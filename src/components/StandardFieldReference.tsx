import { useId, useMemo, useState } from 'react';
import { ChevronDown, Search, X } from 'lucide-react';
import type { IENode } from '../types/ie';
import './standard-field-reference.css';

interface StandardFieldReferenceProps {
  data: IENode[];
  notice?: string;
}

interface ReferenceNode {
  node: IENode;
  path: string;
  children: ReferenceNode[];
  matches: boolean;
  hasMatch: boolean;
}

const metadataPattern = /^\s*(Owner NE|Origin|Why):\s*(.*)$/i;

function Description({ node, search }: { node: IENode; search: string }) {
  const description = node.description?.trim() || '';
  const lines = description.split(/\r?\n/);
  const metadata = lines.flatMap(line => {
    const match = line.match(metadataPattern);
    return match ? [{ label: match[1], value: match[2] }] : [];
  });
  const prose = lines.filter(line => !metadataPattern.test(line)).join('\n').trim();
  const mainText = prose || metadata.find(item => item.label.toLowerCase() === 'why')?.value || '';
  const summary = mainText.length > 220 ? `${mainText.slice(0, 220).trimEnd()}…` : mainText;
  const needsFullText = metadata.length > 0 || prose.length > 220 || lines.length > 4;

  return (
    <>
      {summary && <p className="standard-reference-description">{summary}</p>}
      {needsFullText && <details className="standard-reference-explanation" open={Boolean(search && description.toLocaleLowerCase().includes(search))}>
        <summary>Full details{metadata.length > 0 ? ' and source' : ''}</summary>
        <p>{description}</p>
      </details>}
      {node.paramOrigin?.trim() && node.paramOrigin.trim() !== description && (
        <details className="standard-reference-explanation" open={Boolean(search && node.paramOrigin.toLocaleLowerCase().includes(search))}>
          <summary>Parameter source</summary>
          <p>{node.paramOrigin}</p>
        </details>
      )}
    </>
  );
}

function ReferenceField({ item, search, expansion, setExpansion, globalExpanded, ancestorMatched = false }: {
  item: ReferenceNode;
  search: string;
  expansion: Record<string, boolean>;
  setExpansion: (path: string, expanded: boolean) => void;
  globalExpanded: boolean | null;
  ancestorMatched?: boolean;
}) {
  const { node, path } = item;
  const childId = useId();
  const container = node.type === 'container';
  const expanded = search ? true : (expansion[path] ?? globalExpanded ?? (node.type === 'container' && node.isExpanded !== false));
  const visibleChildren = search && !ancestorMatched && !item.matches
    ? item.children.filter(child => child.hasMatch)
    : item.children;
  const tags = <span className="standard-reference-tags">
    {node.mandatory === true && <span className="standard-reference-required">Required</span>}
    {node.type === 'leaf' && <span title="Data type in the current field model">Type · {node.valueType}</span>}
    {node.type === 'container' && <span>{node.isList ? 'List' : 'Group'} · {node.children.length}</span>}
  </span>;

  return <div className={`standard-reference-node${item.matches && search ? ' standard-reference-match' : ''}`}>
    {container ? <button
      type="button"
      className="standard-reference-group"
      aria-expanded={expanded}
      aria-controls={childId}
      onClick={() => setExpansion(path, !expanded)}
      disabled={Boolean(search)}
    >
      <ChevronDown size={15} aria-hidden="true" className={expanded ? '' : 'standard-reference-chevron-closed'} />
      <span className="standard-reference-name">{node.label}</span>
      {tags}
    </button> : <div className="standard-reference-field-heading"><span className="standard-reference-name">{node.label}</span>{tags}</div>}
    <div className="standard-reference-field-body">
      <Description node={node} search={search} />
      {node.type === 'leaf' && node.placeholder?.trim() && <div className="standard-reference-hint"><span>Format / hint</span><p>{node.placeholder}</p></div>}
      {node.type === 'leaf' && Boolean(node.options?.length) && <details className="standard-reference-options" open={Boolean(search && node.options?.some(option => `${option.label} ${option.value}`.toLocaleLowerCase().includes(search)))}>
        <summary>Options · {node.options!.length}</summary>
        <dl>{node.options!.map((option, index) => <div key={`${index}-${option.value}`}><dt>{String(option.value)}</dt><dd>{option.label}</dd></div>)}</dl>
      </details>}
    </div>
    {container && expanded && <div id={childId} className="standard-reference-children">
      {visibleChildren.map(child => <ReferenceField key={child.path} item={child} search={search} expansion={expansion} setExpansion={setExpansion} globalExpanded={globalExpanded} ancestorMatched={ancestorMatched || item.matches} />)}
      {visibleChildren.length === 0 && <p className="standard-reference-empty-group">No child fields defined</p>}
    </div>}
  </div>;
}

export default function StandardFieldReference({ data, notice = 'Descriptions come from the message library; types reflect the field model.' }: StandardFieldReferenceProps) {
  const [query, setQuery] = useState('');
  const [globalExpanded, setGlobalExpanded] = useState<boolean | null>(null);
  const [expansion, setExpansion] = useState<Record<string, boolean>>({});
  const normalizedQuery = query.trim().toLocaleLowerCase();
  const searchId = useId();
  const { nodes, total, matches } = useMemo(() => {
    let total = 0;
    let matches = 0;
    const walk = (items: IENode[], parent: string): ReferenceNode[] => items.map((node, index) => {
      total += 1;
      const path = `${parent}/${index}:${node.id}`;
      const searchable = [node.label, node.description, node.paramOrigin, node.type === 'leaf' ? node.placeholder : '', node.type === 'leaf' ? node.options?.map(option => `${option.label} ${option.value}`).join(' ') : ''].filter(Boolean).join('\n').toLocaleLowerCase();
      const ownMatch = Boolean(normalizedQuery) && searchable.includes(normalizedQuery);
      if (ownMatch) matches += 1;
      const children = node.type === 'container' ? walk(node.children, path) : [];
      return { node, path, matches: ownMatch, hasMatch: ownMatch || children.some(child => child.hasMatch), children };
    });
    const nodes = walk(data, '');
    return { nodes, total, matches };
  }, [data, normalizedQuery]);
  const visibleNodes = normalizedQuery ? nodes.filter(node => node.hasMatch) : nodes;

  return <section className="standard-reference" aria-label="Standard field reference">
    <div className="standard-reference-intro">
      <span>Field definitions</span><span>{total}</span>
      <p>{notice}</p>
    </div>
    <div className="standard-reference-toolbar">
      <div className="standard-reference-search">
        <Search size={15} aria-hidden="true" />
        <label className="sr-only" htmlFor={searchId}>Search standard fields, descriptions, or constraints</label>
        <input id={searchId} type="search" value={query} onChange={event => setQuery(event.target.value)} placeholder="Search fields, descriptions, or constraints" />
        {query && <button type="button" aria-label="Clear standard field search" onClick={() => setQuery('')}><X size={14} aria-hidden="true" /></button>}
      </div>
      <div className="standard-reference-expand-tools">
        <button type="button" disabled={Boolean(normalizedQuery)} onClick={() => { setExpansion({}); setGlobalExpanded(true); }}>Expand all</button>
        <button type="button" disabled={Boolean(normalizedQuery)} onClick={() => { setExpansion({}); setGlobalExpanded(false); }}>Collapse all</button>
      </div>
    </div>
    {normalizedQuery && <p className="standard-reference-search-status" role="status">{matches ? `${matches} matches; parent groups expanded` : 'No matching fields. Try another field or keyword.'}</p>}
    {!data.length && <p className="standard-reference-empty-group">No standard fields defined for this message.</p>}
    {visibleNodes.map(item => <ReferenceField key={item.path} item={item} search={normalizedQuery} expansion={expansion} globalExpanded={globalExpanded} setExpansion={(path, expanded) => setExpansion(current => ({ ...current, [path]: expanded }))} />)}
  </section>;
}

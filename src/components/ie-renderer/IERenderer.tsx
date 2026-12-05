import { createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, ChevronUp, ChevronsDownUp, ChevronsUpDown, Plus, Minus, Info, Sparkles, GitBranch, Search, X, Copy, Check } from 'lucide-react';
import ReactMarkdown from 'react-markdown';
import { IENode, IEContainer, IELeaf, IETruthEvidence, IETruthFacts, type PrimaryRef } from '../../types/ie';
import { linkifySpec, REMARK_PLUGINS, resolveIeSpecReferences, resolveSpecReference } from '../../utils/markdown';
import type { SpecReferenceLink as SpecReference } from '../../utils/markdown';
import SpecReferenceLink from '../SpecReferenceLink';
import clsx from 'clsx';
import './detail-fields.css';
import { useIETransition } from './useIETransition';
import { formatIeConstraint } from '../../utils/ieExplanation';
import { renderableIETruthClaims } from '../../utils/truthFacts';
import TruthFactClaims from '../TruthFactClaims';
import { TruthReadingContext } from '../TruthReadingContext';
import { resolveDescriptionField } from '../../utils/descriptionFields';
import type { ReactNode } from 'react';

const DetailViewContext = createContext(false);
const ExpansionOverridesContext = createContext<Record<string, boolean>>({});
const SpecReferenceContext = createContext<SpecReference | undefined>(undefined);
const OpenSpecContext = createContext<((url: string) => void) | undefined>(undefined);
const InlineExplanationContext = createContext(false);
const FieldNoteContext = createContext<((path: string[], label: string) => ReactNode) | undefined>(undefined);
const CurrentSearchMatchContext = createContext<string | undefined>(undefined);
const IEExplanationStateContext = createContext<{
  activeId: string | null;
  toggle: (id: string) => void;
  close: (id: string) => void;
  closeAll: () => void;
}>({ activeId: null, toggle: () => undefined, close: () => undefined, closeAll: () => undefined });

const stripIeDisplayHints = (description?: string) => description
  ?.split(/\r?\n/)
  .filter(line => !/^\s*(?:Owner NE|Origin|Why)\s*:/i.test(line) && !/^\s*\(\s*(?:format|len|enum|minimum|maximum|minLength|maxLength|pattern|minItems|maxItems)=/i.test(line))
  .join('\n')
  .trim();

function decodedLeafPresentation(node: IELeaf) {
  let label = node.displayLabel || node.label;
  let text = String(node.displayValue ?? node.value ?? '');
  if (node.displayLabel || node.valuePresentation === 'literal') return { label, text };

  // Decoder summaries repeat the field value and may prefix a bit mask.
  // Keep that original summary in the row tooltip and search index.
  label = label.replace(/^[01.\s]+\s=\s*/, '');
  const separator = label.indexOf(': ');
  if (separator > 0) {
    const suffix = label.slice(separator + 2).trim();
    const enumeration = suffix.match(/^.+\((0x[\da-f]+|\d+)\)$/i);
    if (suffix === text.trim()) label = label.slice(0, separator);
    else if (enumeration && enumeration[1].toLowerCase() === text.trim().toLowerCase()) {
      label = label.slice(0, separator);
      text = suffix;
    }
  }
  return { label, text };
}

function IEExplanation({ id, label, occurrenceId, description, decoderDescription, open, triggerRef, onToggle, onClose }: {
  id: string;
  occurrenceId?: string;
  label: string;
  description?: string;
  decoderDescription?: string;
  open: boolean;
  triggerRef: RefObject<HTMLButtonElement>;
  onToggle: () => void;
  onClose: (restoreFocus?: boolean) => void;
}) {
  const reading = useContext(TruthReadingContext);
  const messageEntry = reading && reading.rootOccurrence === occurrenceId;
  return <button
    ref={triggerRef}
    type="button"
    className={clsx(
      'ie-explanation-trigger inline-flex h-6 w-6 shrink-0 items-center justify-center rounded text-slate-500 hover:bg-slate-100 hover:text-slate-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/40',
      open && 'is-open',
    )}
    aria-label={messageEntry ? 'Read message definition for ' + label : 'View IE explanation for ' + label}
    aria-expanded={messageEntry ? undefined : open}
    aria-controls={open ? id : undefined}
    title={description || decoderDescription}
    onClick={event => {
      event.stopPropagation();
      const messageButton = messageEntry && reading.messageButton.current;
      if (messageButton) {
        if (messageButton.getAttribute('aria-expanded') !== 'true') messageButton.click();
        messageButton.focus();
        return;
      }
      onToggle();
    }}
    onKeyDown={event => {
      if (open && event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onClose(true);
      }
    }}
  >
    <Info className="h-3.5 w-3.5" />
  </button>;
}

export function IEExplanationPanel({ id, label, description, decoderDescription, paramOrigin, truthEvidence, truthFacts, ieDefinitionReference, ieDefinitionReferences, specReference, onOpenSpec, anchorRef, onClose, indent = 28, inline: inlineOverride }: {
  id: string;
  label: string;
  description?: string;
  decoderDescription?: string;
  paramOrigin?: string;
  truthEvidence?: IETruthEvidence;
  truthFacts?: IETruthFacts;
  ieDefinitionReference?: PrimaryRef;
  ieDefinitionReferences?: PrimaryRef[];
  specReference?: SpecReference;
  onOpenSpec?: (url: string) => void;
  anchorRef: RefObject<HTMLButtonElement>;
  onClose: (restoreFocus?: boolean) => void;
  indent?: number;
  inline?: boolean;
}) {
  const inlineContext = useContext(InlineExplanationContext);
  const reading = useContext(TruthReadingContext);
  const hasReadingLayout = truthFacts && reading?.layouts[truthFacts.occurrence.occurrence_id];
  const inline = inlineOverride ?? inlineContext;
  const panelRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<CSSProperties | null>(null);
  const directEvidence = truthEvidence?.basis === 'normative_source'
    && truthEvidence.status === 'available'
    && truthEvidence.semanticReviewStatus === 'reviewed'
    && truthEvidence.sourceHasSemanticText === true
    && truthEvidence.scope === 'ie_definition'
    && Boolean(truthEvidence.sourceFile?.trim())
    && /^[a-f0-9]{64}$/i.test(truthEvidence.sourceSha256 || '')
    && Boolean(truthEvidence.reference?.trim());
  const directReferenceMatch = directEvidence
    ? truthEvidence?.reference?.match(/^\s*(TS\s*\d+\.\d+|RFC\s*\d+)\s*(?:§|section\s+)([\d.]+[a-z]?)\s*$/i)
    : undefined;
  const directReference = directReferenceMatch
    ? resolveSpecReference({
      ts: directReferenceMatch[1],
      section: directReferenceMatch[2],
      document_version: truthEvidence?.documentVersion,
      source_file: truthEvidence?.sourceFile,
      source_sha256: truthEvidence?.sourceSha256,
    })
    : undefined;
  const explicitIeReferences = [
    ...(ieDefinitionReferences || []),
    ...(ieDefinitionReference ? [ieDefinitionReference] : []),
  ].map(resolveSpecReference).filter((reference): reference is NonNullable<typeof reference> => Boolean(reference));
  const resolvedIeReferences = truthFacts ? [] : directReference
    ? [directReference, ...explicitIeReferences]
    : explicitIeReferences.length ? explicitIeReferences
      : truthEvidence ? [] : resolveIeSpecReferences(description, specReference);
  const ieSpecReferences = truthFacts ? [] : [...new Map(resolvedIeReferences.map(reference => [`${reference.url}|${reference.label}`, reference])).values()];
  const displayedMessageReference = truthFacts ? undefined : specReference;
  const displayDescription = stripIeDisplayHints(description);
  const claimFacts = renderableIETruthClaims(truthFacts);
  const hint = (name: string) => description?.split(/\r?\n/).find(line => line.startsWith(name + ':'))?.slice(name.length + 1).trim();
  const purposeHint = hint('Why');
  const purpose = truthFacts ? undefined : purposeHint?.trim() === displayDescription?.trim() ? undefined : purposeHint;
  const owner = truthFacts ? undefined : hint('Owner NE')?.replace(/\s*\(spec\)$/, '');
  const constraint = truthFacts ? undefined : description?.split(/\r?\n/).find(line => /^\s*\(\s*(?:format|len|enum|minimum|maximum|minLength|maxLength|pattern|minItems|maxItems)=/i.test(line));
  const source = truthFacts ? undefined : paramOrigin && paramOrigin !== 'spec' ? paramOrigin : undefined;
  const truthBasis = directEvidence
    ? 'Verified specification text'
    : truthEvidence?.basis === 'structural_position' ? 'Structural position'
      : truthEvidence?.basis === 'unknown' ? 'Unknown basis' : 'Protocol knowledge (not individually verified)';
  const confidence = truthEvidence?.confidence === 'high'
    ? 'High'
    : truthEvidence?.confidence === 'medium' ? 'Medium' : 'Low';
  const evidenceStatus = truthEvidence?.basis === 'structural_position'
    ? 'JSON array zero-based index, not a protocol field'
    : truthEvidence?.status === 'available'
    ? truthEvidence.semanticReviewStatus === 'reviewed'
      ? 'Verified source supports this explanation'
      : truthEvidence.sourceHasSemanticText
        ? 'Source contains semantic text; this explanation is not individually verified'
        : 'Local source does not define this field'
    : 'No direct local source available';
  const openSpecification = onOpenSpec ? (url: string) => {
    if (!inline) onClose(true);
    else anchorRef.current?.focus({ preventScroll: true });
    onOpenSpec(url);
  } : undefined;

  useLayoutEffect(() => {
    if (inline) {
      const panel = panelRef.current;
      const scroll = panel?.closest<HTMLElement>('.preview-detail-scroll');
      if (panel && scroll) {
        const bounds = panel.getBoundingClientRect();
        const viewport = scroll.getBoundingClientRect();
        const overflow = bounds.bottom - viewport.bottom + 12;
        const available = bounds.top - viewport.top - 12;
        if (overflow > 0 && available > 0) scroll.scrollTop += Math.min(overflow, available);
      }
      return;
    }
    const updatePosition = () => {
      const anchor = anchorRef.current;
      const panel = panelRef.current;
      if (!anchor || !panel) return;

      const anchorRect = anchor.getBoundingClientRect();
      const viewportWidth = window.innerWidth;
      const viewportHeight = window.innerHeight;
      if (anchorRect.bottom < 0 || anchorRect.top > viewportHeight) {
        onClose(false);
        return;
      }

      const width = Math.min(360, Math.max(160, viewportWidth - 24));
      const maxHeight = Math.min(viewportHeight * 0.58, 384);
      const panelHeight = Math.min(panel.scrollHeight || 180, maxHeight);
      const below = anchorRect.bottom + 8;
      const above = anchorRect.top - panelHeight - 8;
      const top = below + panelHeight <= viewportHeight - 8
        ? below
        : above >= 8
          ? above
          : Math.max(8, Math.min(below, viewportHeight - panelHeight - 8));
      const left = Math.max(8, Math.min(anchorRect.right - width, viewportWidth - width - 8));
      setPosition({ position: 'fixed', left, top, width, maxHeight, visibility: 'visible' });
    };
    const closeWhenOutside = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (panelRef.current?.contains(target) || anchorRef.current?.contains(target)) return;
      onClose(false);
    };

    updatePosition();
    window.addEventListener('resize', updatePosition);
    document.addEventListener('scroll', updatePosition, true);
    document.addEventListener('pointerdown', closeWhenOutside);
    return () => {
      window.removeEventListener('resize', updatePosition);
      document.removeEventListener('scroll', updatePosition, true);
      document.removeEventListener('pointerdown', closeWhenOutside);
    };
  }, [anchorRef, onClose, inline]);

  const panel = <div
    ref={panelRef}
    id={id}
    role="region"
    aria-label={label + ' IE explanation'}
    className={clsx('ie-explanation-panel', inline && 'ie-explanation-panel--inline')}
    style={inline ? { marginLeft: hasReadingLayout ? 0 : indent } : position || { visibility: 'hidden' }}
    onKeyDown={(event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onClose(true);
      }
    }}
  >
    <div className="ie-explanation-panel__body">
      <header className="ie-explanation-panel__header">
        <h3 className={inline ? 'sr-only' : undefined} title={label}>{inline ? 'Field explanation' : label}</h3>
        <button type="button" aria-label={'Close ' + label + ' IE explanation'} title="Close explanation" onClick={() => onClose(true)}>
          <X aria-hidden="true" size={14} />
        </button>
      </header>
      {!truthFacts && displayDescription && <section>
        {!inline && <h4 className="ie-explanation-panel__section-title">Truth</h4>}
        <div className="ie-explanation-panel__truth">
          <ReactMarkdown remarkPlugins={REMARK_PLUGINS} components={{
            a: ({ href, children }) => truthEvidence
              ? <span>{children}</span>
              : <a href={href} onClick={event => {
                if (!href || !openSpecification || !(href.includes('spec_viewer.html') || href.includes('ts=') || href.includes('/specs/'))) return;
                event.preventDefault();
                openSpecification(href);
              }}>{children}</a>,
          }}>{truthEvidence ? displayDescription || '' : linkifySpec(displayDescription)}</ReactMarkdown>
        </div>
      </section>}
      {truthFacts && <TruthFactClaims claims={claimFacts} subject={truthFacts.occurrence.occurrence_id} onOpenSpec={openSpecification} className="ie-truth-fact-claims" />}
      {truthFacts && !claimFacts.length && <p className="text-xs text-slate-500">No field explanation is available.</p>}
      {(purpose || owner || source || constraint) && <dl className="ie-explanation-facts">
        {purpose && <div><dt>Purpose</dt><dd>{purpose}</dd></div>}
        {owner && <div><dt>Owner NF</dt><dd>{owner}</dd></div>}
        {source && <div><dt>Parameter source</dt><dd>{source}</dd></div>}
        {constraint && <div><dt>Constraints</dt><dd>{inline ? formatIeConstraint(constraint) : constraint}</dd></div>}
      </dl>}
      {!truthFacts && truthEvidence && <dl className="ie-explanation-facts">
        <div><dt>Basis</dt><dd>{truthBasis}</dd></div>
        <div><dt>Confidence</dt><dd>{confidence}</dd></div>
        <div><dt>Source status</dt><dd>{evidenceStatus}</dd></div>
        {truthEvidence.sourceFile && <div><dt>Source file</dt><dd title={truthEvidence.sourceSha256}>{truthEvidence.sourceFile}</dd></div>}
      </dl>}
      {(ieSpecReferences.length > 0 || displayedMessageReference) && <section className="ie-explanation-panel__references">
        {!inline && <h4 className="ie-explanation-panel__section-title">Specification references</h4>}
        <div className="ie-explanation-panel__reference-list">
          {ieSpecReferences.map(reference => <div key={`${reference.url}|${reference.label}`}>
            <span>IE definition</span>
            <SpecReferenceLink reference={reference} onOpen={openSpecification} compact={inline} className="text-xs" />
          </div>)}
          {displayedMessageReference && <div>
            <span>Message</span>
            <SpecReferenceLink reference={displayedMessageReference} onOpen={openSpecification} compact={inline} className="text-xs" />
          </div>}
        </div>
      </section>}
      {!truthFacts && !inline && decoderDescription && <details className="ie-explanation-panel__decoder">
        <summary>Capture decoding</summary>
        <p>{decoderDescription}</p>
      </details>}
    </div>
  </div>;
  return inline ? panel : typeof document === 'undefined' ? null : createPortal(panel, document.body);
}

interface IERendererProps {
  renderFieldNote?: (path: string[], label: string) => ReactNode;
  revealField?: { path: string[] };
  animateChanges?: boolean;
  data: IENode[];
  onDataChange?: (newData: IENode[]) => void;
  readOnly?: boolean;
  detailView?: boolean;
  onExplainField?: (ctx: IEFieldActionContext) => void;
  onTraceField?: (ctx: IEFieldActionContext) => void;
  specReference?: SpecReference;
  onOpenSpec?: (url: string) => void;
}

export interface IEFieldActionContext {
  path: string[];
  node: IELeaf;
  pathIds?: string[];
}

export default function IERenderer({ data, onDataChange, readOnly = false, detailView = false, onExplainField, onTraceField, specReference, onOpenSpec, animateChanges = false, renderFieldNote, revealField }: IERendererProps) {
  const safeData = useMemo(() => (Array.isArray(data) ? data : []), [data]);

  const effectiveReadOnly = readOnly || !onDataChange;
  const [searchTerm, setSearchTerm] = useState('');
  const [globalExpandState, setGlobalExpandState] = useState<boolean | null>(null);
  const [expansionOverrides, setExpansionOverrides] = useState<Record<string, boolean>>({});
  const [matchCursor, setMatchCursor] = useState(0);
  const [activeExplanationId, setActiveExplanationId] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const lastReveal = useRef<typeof revealField>();
  useLayoutEffect(() => {
    if (!revealField) {
      rootRef.current?.querySelector('[data-walkthrough-field-focus]')?.removeAttribute('data-walkthrough-field-focus');
      lastReveal.current = undefined;
      return;
    }
    if (lastReveal.current === revealField || !resolveDescriptionField(safeData, revealField.path)) return;
    const frame = requestAnimationFrame(() => {
      const value = JSON.stringify(revealField.path);
      const trigger = Array.from(rootRef.current?.querySelectorAll<HTMLButtonElement>('[data-field-note-path]') ?? [])
        .find(button => button.dataset.fieldNotePath === value);
      const row = Array.from(rootRef.current?.querySelectorAll<HTMLElement>('[data-ie-node-path]') ?? [])
        .find(element => element.dataset.ieNodePath === value);
      const target = trigger ?? row;
      if (!target) return;
      lastReveal.current = revealField;
      if (!trigger && row) {
        rootRef.current?.querySelector('[data-walkthrough-field-focus]')?.removeAttribute('data-walkthrough-field-focus');
        row.setAttribute('data-walkthrough-field-focus', '');
        row.tabIndex = -1;
      }
      target.scrollIntoView?.({ block: 'center', inline: 'nearest' });
      target.focus({ preventScroll: true });
    });
    setExpansionOverrides(current => ({ ...current, ...Object.fromEntries(revealField.path.slice(0, -1).map(id => [id, true])) }));
    return () => cancelAnimationFrame(frame);
  }, [revealField, safeData]);
  useIETransition(rootRef, safeData, animateChanges && effectiveReadOnly);
  const explanationState = useMemo(() => ({
    activeId: activeExplanationId,
    toggle: (id: string) => setActiveExplanationId(current => current === id ? null : id),
    close: (id: string) => setActiveExplanationId(current => current === id ? null : current),
    closeAll: () => setActiveExplanationId(null),
  }), [activeExplanationId]);

  const nodeStats = useMemo(() => {
    let count = 0;
    const stack: Array<{ node: IENode; depth: number }> = [];
    for (let i = safeData.length - 1; i >= 0; i -= 1) {
      stack.push({ node: safeData[i], depth: 1 });
    }
    let maxDepth = 1;
    while (stack.length) {
      const item = stack.pop();
      if (!item) break;
      count += 1;
      if (item.depth > maxDepth) maxDepth = item.depth;
      if (item.node.type === 'container' && Array.isArray(item.node.children)) {
        for (let i = item.node.children.length - 1; i >= 0; i -= 1) {
          stack.push({ node: item.node.children[i], depth: item.depth + 1 });
        }
      }
    }
    return { count, maxDepth };
  }, [safeData]);

  const normalizedSearch = searchTerm.trim().toLowerCase();
  const searchState = useMemo(() => {
    if (!normalizedSearch) {
      return { matchedIds: new Set<string>(), expandedContainerIds: new Set<string>(), matchIds: [] as string[], matchCount: 0 };
    }
    const matchedIds = new Set<string>();
    const expandedContainerIds = new Set<string>();
    const matchIds: string[] = [];
    const pathQuery = normalizedSearch.split(/\s*>\s*/);
    const searchesPath = pathQuery.length > 1 && pathQuery.every(Boolean);

    const walk = (node: IENode, ancestors: string[], pathLabels: string[]) => {
      const label = String(node.label || '');
      const displayLabel = String(node.displayLabel || label);
      const description = String((node as { description?: unknown }).description || '');
      const fullPath = [...pathLabels, displayLabel.toLowerCase()];
      const value = node.type === 'leaf' ? String(node.displayValue ?? node.value ?? '') : '';
      const ownText = `${label}\n${displayLabel}\n${description}\n${value}`.toLowerCase();
      const pathOffset = fullPath.length - pathQuery.length;
      const isMatch = ownText.includes(normalizedSearch) || (searchesPath && pathOffset >= 0
        && pathQuery.every((segment, index) => fullPath[pathOffset + index].includes(segment)));
      if (isMatch) {
        const id = String((node as { id?: unknown }).id || '');
        if (id) {
          if (!matchedIds.has(id)) {
            matchedIds.add(id);
            matchIds.push(id);
          }
        }
        for (const ancId of ancestors) {
          if (ancId) expandedContainerIds.add(ancId);
        }
        if (node.type === 'container' && id) {
          expandedContainerIds.add(id);
        }
      }
      if (node.type === 'container') {
        const nextAncestors = [...ancestors, node.id];
        for (const child of node.children || []) {
          walk(child, nextAncestors, fullPath);
        }
      }
    };

    for (const root of safeData) {
      walk(root, [], []);
    }
    return { matchedIds, expandedContainerIds, matchIds, matchCount: matchedIds.size };
  }, [safeData, normalizedSearch]);

  const showTools = nodeStats.count >= 12 || nodeStats.maxDepth >= 4;

  const escapeCssString = (value: string): string => {
    // Escape for use inside a CSS string literal: "[attr=\"...\"]"
    // https://www.w3.org/TR/css-syntax-3/#string-token-diagram
    let out = '';
    for (let i = 0; i < value.length; i += 1) {
      const ch = value[i];
      const code = value.charCodeAt(i);
      if (ch === '\\') {
        out += '\\\\';
      } else if (ch === '"') {
        out += '\\"';
      } else if (code === 0x0000) {
        out += '\\0 ';
      } else if (code === 0x000a) {
        out += '\\A ';
      } else if (code === 0x000d) {
        out += '\\D ';
      } else if (code === 0x000c) {
        out += '\\C ';
      } else if (code < 0x0020 || code === 0x007f) {
        out += `\\${code.toString(16).toUpperCase()} `;
      } else {
        out += ch;
      }
    }
    return out;
  };

  const scrollToMatch = (cursor: number) => {
    const ids = searchState.matchIds;
    if (!ids.length) return;
    const idx = ((cursor % ids.length) + ids.length) % ids.length;
    const id = ids[idx];
    if (!id) return;

    const selector = `[data-ie-node-id="${escapeCssString(id)}"]`;
    const root = rootRef.current;
    let target = root?.querySelector<HTMLElement>(selector) || null;
    if (!target && root) {
      // Fallback: avoid selector escaping pitfalls by scanning data attributes (only used when querySelector fails).
      const nodes = root.querySelectorAll<HTMLElement>('[data-ie-node-id]');
      for (const node of Array.from(nodes)) {
        if (node.getAttribute('data-ie-node-id') === id) {
          target = node;
          break;
        }
      }
    }
    if (!target) {
      // A match may live inside a group the user has since collapsed.
      setExpansionOverrides({});
      setGlobalExpandState(null);
      requestAnimationFrame(() => {
        root?.querySelector<HTMLElement>(selector)?.scrollIntoView({ block: 'center', inline: 'nearest' });
      });
      return;
    }
    try {
      target.scrollIntoView({ block: 'center', inline: 'nearest' });
    } catch {
      // ignore
    }
  };

  useEffect(() => {
    if (!normalizedSearch) {
      setMatchCursor(0);
      return;
    }
    // When search changes, jump to the first match (if any).
    if (!searchState.matchIds.length) {
      setMatchCursor(0);
      return;
    }
    setMatchCursor(0);
    scrollToMatch(0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [normalizedSearch, searchState.matchCount]);

  const handleNodeChange = (index: number, newNode: IENode) => {
    if (!onDataChange) return;
    const newData = [...safeData];
    newData[index] = newNode;
    onDataChange(newData);
  };

  const changeSearch = (value: string) => {
    setSearchTerm(value);
    setExpansionOverrides({});
    setGlobalExpandState(null);
    explanationState.closeAll();
  };

  const matchPosition = searchState.matchCount > 0
    ? ((matchCursor % searchState.matchCount) + searchState.matchCount) % searchState.matchCount + 1
    : 0;
  const matchNavigation = (!effectiveReadOnly || matchPosition > 0) && (
    <div className="ie-search-navigation" role="group" aria-label="Search result navigation">
      <button type="button" disabled={!matchPosition} title="Previous match (Shift+Enter)" aria-label={effectiveReadOnly ? 'Previous match' : undefined}
        className="h-8 rounded-md border border-gray-200 bg-white px-2 text-[11px] font-semibold text-gray-700 hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-60"
        onClick={() => moveMatch(-1)}>
        {effectiveReadOnly ? <ChevronUp aria-hidden="true" size={15} /> : 'Prev'}
      </button>
      <button type="button" disabled={!matchPosition} title="Next match (Enter)" aria-label={effectiveReadOnly ? 'Next match' : undefined}
        className="h-8 rounded-md border border-gray-200 bg-white px-2 text-[11px] font-semibold text-gray-700 hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-60"
        onClick={() => moveMatch(1)}>
        {effectiveReadOnly ? <ChevronDown aria-hidden="true" size={15} /> : 'Next'}
      </button>
    </div>
  );

  function moveMatch(delta: number) {
    if (!searchState.matchIds.length) return;
    const next = matchCursor + delta;
    setMatchCursor(next);
    scrollToMatch(next);
  }

  return (
    <FieldNoteContext.Provider value={renderFieldNote}>
    <IEExplanationStateContext.Provider value={explanationState}>
    <DetailViewContext.Provider value={detailView && effectiveReadOnly}>
    <ExpansionOverridesContext.Provider value={expansionOverrides}>
    <SpecReferenceContext.Provider value={specReference}>
    <OpenSpecContext.Provider value={onOpenSpec}>
    <InlineExplanationContext.Provider value={effectiveReadOnly}>
    <CurrentSearchMatchContext.Provider value={searchState.matchIds[matchPosition - 1]}>
    <div ref={rootRef} className={clsx('space-y-0 text-[12px] font-sans border-t border-gray-100', effectiveReadOnly ? 'ie-reading-view' : 'ie-editing-view', detailView && effectiveReadOnly && 'ie-detail-view')}>
      {showTools && (
        <div className="ie-tree-toolbar sticky top-0 z-10 border-b border-gray-100 bg-white px-2 py-2">
          <div className="ie-search-tools flex items-center gap-2">
            <div className="ie-search-input relative flex-1">
              <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500" aria-hidden="true" />
              <input
                ref={searchInputRef}
                value={searchTerm}
                onChange={event => changeSearch(event.target.value)}
                placeholder={effectiveReadOnly ? 'Search fields…' : 'Search IE name/path…'}
                aria-label="Search fields, paths, or values"
                className="h-8 w-full rounded-md border border-gray-200 bg-white pl-7 pr-8 text-[12px] text-gray-800 shadow-sm outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-500/10"
                onKeyDown={(event) => {
                  if (!normalizedSearch || !searchState.matchIds.length) return;
                  if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
                  event.preventDefault();
                  moveMatch(event.shiftKey ? -1 : 1);
                }}
              />
              {searchTerm.trim() && (
                <button
                  type="button"
                  className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-1 text-gray-400 hover:bg-gray-100 hover:text-gray-600"
                  onClick={() => { changeSearch(''); searchInputRef.current?.focus(); }}
                  title="Clear search"
                  aria-label="Clear field search"
                >
                  <X className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              )}
            </div>
            {!effectiveReadOnly && matchNavigation}
            <div className="ie-expansion-controls" role="group" aria-label="Field hierarchy">
            <button
              type="button"
              className="h-8 rounded-md border border-gray-200 bg-white px-2 text-[11px] font-semibold text-gray-700 hover:bg-gray-50"
              onClick={() => {
                setGlobalExpandState(true);
                setExpansionOverrides({});
              }}
              title="Expand all"
              aria-label={effectiveReadOnly ? 'Expand all fields' : undefined}
            >
              {effectiveReadOnly ? <ChevronsUpDown aria-hidden="true" size={15} /> : 'Expand'}
            </button>
            <button
              type="button"
              className="h-8 rounded-md border border-gray-200 bg-white px-2 text-[11px] font-semibold text-gray-700 hover:bg-gray-50"
              onClick={() => {
                setGlobalExpandState(false);
                setExpansionOverrides({});
                explanationState.closeAll();
              }}
              title="Collapse all"
              aria-label={effectiveReadOnly ? 'Collapse all fields' : undefined}
            >
              {effectiveReadOnly ? <ChevronsDownUp aria-hidden="true" size={15} /> : 'Collapse'}
            </button>
            </div>
          </div>
          <div className="ie-search-results">
            <div className="ie-search-status text-[11px] text-slate-600" role="status">
              {normalizedSearch && (matchPosition ? `Match ${matchPosition} of ${searchState.matchCount}` : 'No matching fields')}
            </div>
            {effectiveReadOnly && matchNavigation}
          </div>
        </div>
      )}
      {safeData.map((node, index) => (
        <IENodeComponent 
            key={node.id} 
            node={node} 
            level={0} 
            index={index}
            path={[]}
            pathIds={[]}
            readOnly={effectiveReadOnly}
            onExplainField={onExplainField}
            onTraceField={onTraceField}
            searchMatchedIds={searchState.matchedIds}
            searchExpandedContainerIds={searchState.expandedContainerIds}
            globalExpandState={globalExpandState}
            onUserToggleContainer={(id, expanded) => {
              if (!expanded) explanationState.closeAll();
              setExpansionOverrides(current => ({ ...current, [id]: expanded }));
            }}
            onChange={onDataChange ? (newNode) => handleNodeChange(index, newNode) : undefined}
        />
      ))}
    </div>
    </CurrentSearchMatchContext.Provider>
    </InlineExplanationContext.Provider>
    </OpenSpecContext.Provider>
    </SpecReferenceContext.Provider>
    </ExpansionOverridesContext.Provider>
    </DetailViewContext.Provider>
    </IEExplanationStateContext.Provider>
    </FieldNoteContext.Provider>
  );
}

interface IENodeProps {
  node: IENode;
  level: number;
  index: number;
  path: string[];
  pathIds: string[];
  readOnly: boolean;
  searchMatchedIds: Set<string>;
  searchExpandedContainerIds: Set<string>;
  globalExpandState: boolean | null;
  onUserToggleContainer: (id: string, expanded: boolean) => void;
  onChange?: (node: IENode) => void;
  onExplainField?: (ctx: IEFieldActionContext) => void;
  onTraceField?: (ctx: IEFieldActionContext) => void;
}

function IENodeComponent({
  node,
  level,
  index,
  path,
  pathIds,
  readOnly,
  searchMatchedIds,
  searchExpandedContainerIds,
  globalExpandState,
  onUserToggleContainer,
  onChange,
  onExplainField,
  onTraceField,
}: IENodeProps) {
  if (node.type === 'container') {
    return (
      <IEContainerComponent
        node={node}
        level={level}
        index={index}
        path={path}
        pathIds={pathIds}
        readOnly={readOnly}
        onChange={onChange}
        onExplainField={onExplainField}
        onTraceField={onTraceField}
        searchMatchedIds={searchMatchedIds}
        searchExpandedContainerIds={searchExpandedContainerIds}
        globalExpandState={globalExpandState}
        onUserToggleContainer={onUserToggleContainer}
      />
    );
  } else {
    return (
      <IELeafComponent
        node={node}
        level={level}
        index={index}
        path={path}
        pathIds={pathIds}
        readOnly={readOnly}
        onChange={onChange}
        onExplainField={onExplainField}
        onTraceField={onTraceField}
        searchMatchedIds={searchMatchedIds}
      />
    );
  }
}

function IEContainerComponent({
  node,
  level,
  path,
  pathIds,
  readOnly,
  onChange,
  onExplainField,
  onTraceField,
  searchMatchedIds,
  searchExpandedContainerIds,
  globalExpandState,
  onUserToggleContainer,
}: {
  node: IEContainer;
  level: number;
  index?: number;
  path: string[];
  pathIds: string[];
  readOnly: boolean;
  onChange?: (node: IENode) => void;
  onExplainField?: (ctx: IEFieldActionContext) => void;
  onTraceField?: (ctx: IEFieldActionContext) => void;
  searchMatchedIds: Set<string>;
  searchExpandedContainerIds: Set<string>;
  globalExpandState: boolean | null;
  onUserToggleContainer: (id: string, expanded: boolean) => void;
}) {
  const currentSearchMatch = useContext(CurrentSearchMatchContext) === node.id;
  const detailView = useContext(DetailViewContext);
  const specReference = useContext(SpecReferenceContext);
  const nodeSpecReference = node.truthReference ? resolveSpecReference(node.truthReference) || specReference : specReference;
  const onOpenSpec = useContext(OpenSpecContext);
  const explanationState = useContext(IEExplanationStateContext);
  const explanationId = useId();
  const explanationTriggerRef = useRef<HTMLButtonElement>(null);
  const explanationOpen = explanationState.activeId === explanationId;
  const displayLabel = node.displayLabel || node.label;
  const expansionOverrides = useContext(ExpansionOverridesContext);
  const renderFieldNote = useContext(FieldNoteContext);
  const shouldExpandForSearch = searchExpandedContainerIds.has(node.id);
  const [localExpanded, setLocalExpanded] = useState(node.isExpanded !== false);
  const isExpanded = expansionOverrides[node.id] ?? (globalExpandState !== null ? globalExpandState : shouldExpandForSearch ? true : localExpanded);
  const closeExplanation = (restoreFocus = false) => {
    explanationState.close(explanationId);
    if (restoreFocus) requestAnimationFrame(() => explanationTriggerRef.current?.focus({ preventScroll: true }));
  };

  const cloneId = (seed: string) => `${seed}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  const cloneForList = (source: IENode): IENode => {
    if (source.type === 'leaf') {
      return {
        ...source,
        id: cloneId(source.id),
        value: '',
        displayValue: undefined,
        valueSource: 'user',
      };
    }
    return {
      ...source,
      id: cloneId(source.id),
      children: source.children.map(cloneForList),
    };
  };

  const handleChildChange = (childIndex: number, newChild: IENode) => {
      if (!onChange) return;
      const newChildren = [...node.children];
      newChildren[childIndex] = newChild;
      onChange({ ...node, children: newChildren });
  };

  const handleAddListItem = (event: ReactMouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    if (readOnly) return;
    if (!onChange) return;
    const template = node.children[node.children.length - 1];
    if (!template) return;
    onChange({ ...node, children: [...node.children, cloneForList(template)] });
  };

  const handleRemoveListItem = (event: ReactMouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    if (readOnly) return;
    if (!onChange) return;
    if (node.children.length <= 1) return;
    onChange({ ...node, children: node.children.slice(0, -1) });
  };

  return (
    <div>
      <div className={clsx('ie-explanation-anchor', explanationOpen && 'is-explanation-open')}>
      {/* Container Header */}
      <div
        data-ie-node-id={node.id}
        data-ie-search-match={currentSearchMatch ? 'current' : searchMatchedIds.has(node.id) ? 'match' : undefined}
        aria-current={currentSearchMatch || undefined}
        data-ie-node-path={JSON.stringify([...pathIds, node.id])}
        data-ie-depth={level}
        className={clsx(
            "ie-container-header flex w-full items-center group border-b border-gray-100 transition-colors",
            "bg-transparent hover:bg-gray-50"
        )}
        style={{ paddingLeft: `${(detailView ? Math.min(level, 4) * 12 : level * 16) + 8}px` }}
      >
        <button
          type="button"
          className="flex min-w-0 flex-1 items-center py-1.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/20 focus-visible:ring-inset"
          aria-expanded={isExpanded}
          onClick={(event) => {
            event.stopPropagation();
            onUserToggleContainer(node.id, !isExpanded);
            setLocalExpanded(!isExpanded);
          }}
        >
          {/* Chevron */}
          <span className="mr-2 text-gray-400 shrink-0 transition-transform duration-200" style={{ transform: isExpanded ? 'rotate(0deg)' : 'rotate(-90deg)' }}>
            <ChevronDown className="w-3.5 h-3.5" />
          </span>
          
          {/* Label */}
          <span
            className="truncate font-semibold text-gray-700"
            title={node.label}
          >
          {displayLabel}
          </span>
          {node.mandatory && <span className="text-red-500 ml-1">*</span>}
        </button>
        {(readOnly || node.description || node.paramOrigin || node.truthFacts) && <span className={clsx('ie-explanation-slot', readOnly && 'ie-explanation-slot--reserved')}>
          {(node.description || node.paramOrigin || node.truthFacts) && <IEExplanation
            occurrenceId={node.truthFacts?.occurrence.occurrence_id}
            id={explanationId}
            label={displayLabel}
            description={node.truthFacts ? undefined : node.description}
            decoderDescription={node.truthFacts ? undefined : node.decoderDescription}
            open={explanationOpen}
            triggerRef={explanationTriggerRef}
            onToggle={() => explanationState.toggle(explanationId)}
            onClose={closeExplanation}
          />}
        </span>}

        {renderFieldNote?.([...pathIds, node.id], node.label)}
        {/* Actions for Container */}
        {node.isList && !readOnly && (
          <div className="flex items-center space-x-1 px-2 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 transition-opacity">
            <button
              type="button"
              className="p-1 hover:bg-gray-200 text-gray-400 hover:text-gray-700 rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/30 focus-visible:ring-offset-1"
              onClick={handleAddListItem}
              title="Add list item"
              aria-label="Add list item"
            >
              <Plus className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              className={clsx(
                'p-1 rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/30 focus-visible:ring-offset-1',
                node.children.length <= 1
                  ? 'cursor-not-allowed text-gray-200'
                  : 'hover:bg-gray-200 text-gray-400 hover:text-gray-700',
              )}
              onClick={handleRemoveListItem}
              disabled={node.children.length <= 1}
              title={node.children.length <= 1 ? 'Cannot remove the last item' : 'Remove last list item'}
              aria-label="Remove last list item"
            >
              <Minus className="w-3.5 h-3.5" />
            </button>
          </div>
        )}
      </div>

      {explanationOpen && (node.description || node.paramOrigin || node.truthFacts) && <IEExplanationPanel
        id={explanationId}
        label={displayLabel}
        description={node.description}
        decoderDescription={node.decoderDescription}
        paramOrigin={node.paramOrigin}
        truthEvidence={node.truthEvidence}
        truthFacts={node.truthFacts}
        ieDefinitionReference={node.ieDefinitionReference}
        ieDefinitionReferences={node.ieDefinitionReferences}
        specReference={nodeSpecReference}
        onOpenSpec={onOpenSpec}
        anchorRef={explanationTriggerRef}
        onClose={closeExplanation}
        indent={(detailView ? Math.min(level, 4) * 12 : level * 16) + 28}
      />}
      </div>

      {/* Children */}
      {isExpanded && (
        <div className="relative">
           {/* Tree Guide Line */}
           <div 
             className="ie-tree-guide absolute top-0 bottom-0 border-l border-gray-100 pointer-events-none" 
             style={{ left: `${detailView ? Math.min(level + 1, 4) * 12 + 15 : (level + 1) * 16 + 15}px` }}
           />
           {node.children.map((child, childIndex) => {
             const nextPath = [...path, node.label];
             const nextPathIds = [...pathIds, node.id || `${node.label || 'group'}-${childIndex}`];
             return (
                <IENodeComponent 
                  key={child.id} 
                  node={child} 
                  level={level + 1} 
                  index={childIndex}
                  path={nextPath}
                  pathIds={nextPathIds}
                  readOnly={readOnly}
                  onExplainField={onExplainField}
                  onTraceField={onTraceField}
                  searchMatchedIds={searchMatchedIds}
                  searchExpandedContainerIds={searchExpandedContainerIds}
                  globalExpandState={globalExpandState}
                  onUserToggleContainer={onUserToggleContainer}
                  onChange={(newChild) => handleChildChange(childIndex, newChild)}
              />
             );
           })}
        </div>
      )}
    </div>
  );
}

function IELeafComponent({
  node,
  level,
  index,
  path,
  pathIds,
  readOnly,
  onChange,
  onExplainField,
  onTraceField,
  searchMatchedIds,
}: {
  node: IELeaf;
  level: number;
  index?: number;
  path: string[];
  pathIds: string[];
  readOnly: boolean;
  onChange?: (node: IENode) => void;
  onExplainField?: (ctx: IEFieldActionContext) => void;
  onTraceField?: (ctx: IEFieldActionContext) => void;
  searchMatchedIds: Set<string>;
}) {
    const currentSearchMatch = useContext(CurrentSearchMatchContext) === node.id;
    const renderFieldNote = useContext(FieldNoteContext);
    const detailView = useContext(DetailViewContext);
    const specReference = useContext(SpecReferenceContext);
    const nodeSpecReference = node.truthReference ? resolveSpecReference(node.truthReference) || specReference : specReference;
    const onOpenSpec = useContext(OpenSpecContext);
    const explanationState = useContext(IEExplanationStateContext);
    const explanationId = useId();
    const explanationTriggerRef = useRef<HTMLButtonElement>(null);
    const explanationOpen = explanationState.activeId === explanationId;
    const displayLabel = node.displayLabel || node.label;
    const closeExplanation = (restoreFocus = false) => {
      explanationState.close(explanationId);
      if (restoreFocus) requestAnimationFrame(() => explanationTriggerRef.current?.focus({ preventScroll: true }));
    };
    const presentation = detailView ? decodedLeafPresentation(node) : { label: node.displayLabel || node.label, text: String(node.displayValue ?? node.value ?? '') };
    const leafDisplayText = presentation.text;
    const isBytes = detailView && node.valuePresentation !== 'literal' && (node.valueType === 'hex' || /^(?:[\da-f]{2}[:\s]?){16,}$/i.test(leafDisplayText.trim()));
    // Decoders sometimes repeat a long byte preview in the field name itself.
    // Preserve the source label as a tooltip and in field actions/search.
    const visibleLabel = isBytes
      ? presentation.label.replace(/:\s*(?:0x)?[\da-f\s:]{32,}(?:\s*(?:\.{3}|…))?\s*$/i, '').trim()
      : presentation.label;
    const stacked = detailView && (isBytes || leafDisplayText.length > 36 || /[\r\n]|:\/\/|^[\da-f]{8}-[\da-f]{4}-/i.test(leafDisplayText) || visibleLabel.length > 38);
    const copyableText = detailView && !isBytes && (leafDisplayText.length > 28 || /[\r\n]|:\/\/|^[\da-f]{8}-[\da-f]{4}-/i.test(leafDisplayText));
    const valueSourceBadge =
        node.valueSource === 'user'
            ? { label: 'override', className: 'border-blue-200 bg-blue-50 text-blue-700' }
            : node.valueSource === 'ai'
              ? { label: 'ai', className: 'border-violet-200 bg-violet-50 text-violet-700' }
              : null;

    const handleChange = (value: string | number | boolean) => {
        if (onChange) {
            onChange({ ...node, value, displayValue: String(value), valueSource: 'user' });
        }
    };

    const inputId = useId();
    const inputLabelId = `${inputId}-label`;
    // Determine how to render the value based on type
    const renderValueInput = () => {
        if (readOnly || node.isReadOnly) {
            if (detailView && isBytes && leafDisplayText.trim()) return <ByteValue text={leafDisplayText} label={node.label} />;
            const displayRaw = detailView ? leafDisplayText : node.displayValue ?? node.value;
            const displayText =
                displayRaw === undefined || displayRaw === null
                    ? ''
                    : typeof displayRaw === 'string'
                      ? displayRaw
                      : String(displayRaw);
            const cleaned = displayText.trim();
            if (!cleaned) {
                if (node.placeholder) {
                    return (
                        <span className="text-gray-400 italic" title="Example value">
                            e.g. {node.placeholder}
                        </span>
                    );
                }
                return <span className="text-gray-400">-</span>;
            }
            if (copyableText) return <CopyableTextValue text={displayText} rawText={String(node.value ?? displayRaw)} label={node.label} />;
            return <span className={clsx(detailView ? 'ie-display-text' : 'text-gray-600', readOnly && displayText.length > 28 && 'ie-reading-long-value')}>{detailView ? displayText : cleaned}</span>;
        }

        if (node.valueType === 'boolean') {
            return (
                <input 
                    type="checkbox"
                    id={inputId}
                    aria-labelledby={inputLabelId}
                    checked={!!node.value} 
                    onChange={(e) => handleChange(e.target.checked)}
                    className="rounded border-gray-300 text-blue-600 focus:ring-blue-500"
                />
            );
        }

        if (node.valueType === 'enum' && Array.isArray(node.options) && node.options.length) {
            const current = String(node.value ?? '');
            return (
                <select
                    id={inputId}
                    aria-labelledby={inputLabelId}
                    value={current}
                    onChange={(e) => {
                        const nextRaw = e.target.value;
                        const match = node.options?.find((opt) => String(opt.value) === nextRaw);
                        handleChange((match ? match.value : nextRaw) as string | number | boolean);
                    }}
                    className="max-w-full bg-transparent border-none p-0 text-gray-800 text-[12px] focus:ring-0"
                >
                    {node.options.map((opt) => (
                        <option key={`${opt.label}-${String(opt.value)}`} value={String(opt.value)}>
                            {opt.label}
                        </option>
                    ))}
                </select>
            );
        }

          if (node.valueType === 'number') {
              return (
                  <input
                      type="number"
                      id={inputId}
                      aria-labelledby={inputLabelId}
                      value={String(node.value ?? '')}
                    onChange={(e) => {
                        const next = e.target.value;
                        if (next === '') return handleChange('');
                        const parsed = Number(next);
                        handleChange(Number.isFinite(parsed) ? parsed : next);
                      }}
                      className="w-full bg-transparent border-none p-0 text-gray-800 text-[12px] focus:ring-0 placeholder-gray-400"
                      placeholder={node.placeholder ? `e.g. ${node.placeholder}` : 'Value...'}
                  />
              );
          }
        
        // Default text/hex/number input
        return (
            <input 
                type="text"
                id={inputId}
                aria-labelledby={inputLabelId}
                value={String(node.value)} 
                onChange={(e) => handleChange(e.target.value)}
                className="w-full bg-transparent border-none p-0 text-gray-800 text-[12px] focus:ring-0 placeholder-gray-400"
                placeholder={node.placeholder ? `e.g. ${node.placeholder}` : 'Value...'}
            />
        );
    };

    return (
        <div className={clsx('ie-field-item min-w-0', explanationOpen && 'is-explanation-open')}>
        <div 
            data-ie-node-id={node.id}
            data-ie-search-match={currentSearchMatch ? 'current' : searchMatchedIds.has(node.id) ? 'match' : undefined}
            aria-current={currentSearchMatch || undefined}
            data-ie-node-path={JSON.stringify([...pathIds, node.id])}
            data-ie-depth={level}
            className={clsx('ie-field-row flex items-center py-1.5 px-2 border-b border-gray-100 hover:bg-gray-50 group', stacked && 'ie-field-stacked', detailView && visibleLabel.length > 17 && 'ie-field-long-label', readOnly && !detailView && leafDisplayText.length > 48 && 'ie-reading-wide-value', (node.valueType === 'number' || typeof node.value === 'number') && 'ie-field-number')}
            style={{ paddingLeft: `${readOnly && level === 0 ? 8 : (detailView ? Math.min(level, 4) * 12 : level * 16) + 28}px` }}
        >
            <div className="ie-field-label flex-1 min-w-0 mr-4">
                <div className="flex items-center">
                    <span
                      className="truncate text-gray-600"
                      title={node.label}
                      id={inputLabelId}
                    >
                      {node.displayLabel || visibleLabel}
                    </span>
                    {node.mandatory && <span className="text-red-500 ml-0.5">*</span>}
                    {renderFieldNote?.([...pathIds, node.id], node.label)}
                    {(readOnly || node.description || node.paramOrigin || node.truthFacts) && <span className={clsx('ie-explanation-slot', readOnly && 'ie-explanation-slot--reserved')}>
                      {(node.description || node.paramOrigin || node.truthFacts) && <IEExplanation
                        occurrenceId={node.truthFacts?.occurrence.occurrence_id}
                        id={explanationId}
                        label={displayLabel}
                        description={node.truthFacts ? undefined : node.description}
                        decoderDescription={node.truthFacts ? undefined : node.decoderDescription}
                        open={explanationOpen}
                        triggerRef={explanationTriggerRef}
                        onToggle={() => explanationState.toggle(explanationId)}
                        onClose={closeExplanation}
                      />}
                    </span>}
                    {!node.truthFacts && (node as { paramOrigin?: string; configChain?: { lt_gui: string; dallas_config: string; runtime_field: string } }).paramOrigin && (() => {
                        const po = (node as { paramOrigin?: string; configChain?: { lt_gui: string; dallas_config: string; runtime_field: string } });
                        const chain = po.configChain;
                        const tip = chain
                          ? `${po.paramOrigin}\n\n⛓ Config chain:\n  GUI: ${chain.lt_gui}\n  Dallas: ${chain.dallas_config}\n  Runtime: ${chain.runtime_field}`
                          : po.paramOrigin!;
                        return (
                          <span className="ml-1.5 shrink-0" title={tip}>
                            <span className={`inline-block w-3 h-3 text-[10px] leading-3 text-center rounded-full cursor-help ${chain ? 'bg-emerald-100 text-emerald-600' : 'bg-amber-100 text-amber-600'}`}>⇐</span>
                          </span>
                        );
                    })()}
                    {valueSourceBadge && (
                      <span
                        className={clsx(
                          'ml-2 rounded-full border px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide',
                          valueSourceBadge.className,
                        )}
                        title={
                          node.valueSource === 'user'
                            ? 'This IE value is overridden in the case.'
                            : node.valueSource === 'ai'
                              ? 'This IE value was set by AI.'
                              : undefined
                        }
                      >
                        {valueSourceBadge.label}
                      </span>
                    )}
                </div>
            </div>

            <div className="ie-field-content flex items-center gap-2">
              {(onExplainField || onTraceField) && (
                <div className="flex items-center gap-1 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
                  {onExplainField && (
                    <button
                      type="button"
                      className="rounded-full border border-blue-100 bg-white p-1 text-blue-500 shadow-sm hover:bg-blue-50"
                      onClick={(event) => {
                        event.stopPropagation();
                        const fullPath = [...path, node.label];
                        const fullPathIds = [...pathIds, node.id || `${node.label || 'ie'}-${index ?? 0}`];
                        onExplainField({ node, path: fullPath, pathIds: fullPathIds });
                      }}
                      title="Explain this IE"
                    >
                      <Sparkles className="h-3 w-3" />
                    </button>
                  )}
                  {onTraceField && (
                    <button
                      type="button"
                      className="rounded-full border border-amber-100 bg-white p-1 text-amber-600 shadow-sm hover:bg-amber-50"
                      onClick={(event) => {
                        event.stopPropagation();
                        const fullPath = [...path, node.label];
                        const fullPathIds = [...pathIds, node.id || `${node.label || 'ie'}-${index ?? 0}`];
                        onTraceField({ node, path: fullPath, pathIds: fullPathIds });
                      }}
                      title="Trace this IE across the flow"
                    >
                      <GitBranch className="h-3 w-3" />
                    </button>
                  )}
                </div>
              )}
              <div className="ie-field-value flex-1 min-w-0 max-w-[50%] text-right">
                {renderValueInput()}
              </div>
            </div>
        </div>
        {explanationOpen && (node.description || node.paramOrigin || node.truthFacts) && <IEExplanationPanel
          id={explanationId}
            label={displayLabel}
          description={node.description}
          decoderDescription={node.decoderDescription}
          paramOrigin={node.paramOrigin}
          truthEvidence={node.truthEvidence}
          truthFacts={node.truthFacts}
          ieDefinitionReference={node.ieDefinitionReference}
          ieDefinitionReferences={node.ieDefinitionReferences}
          specReference={nodeSpecReference}
          onOpenSpec={onOpenSpec}
          anchorRef={explanationTriggerRef}
          onClose={closeExplanation}
          indent={(detailView ? Math.min(level, 4) * 12 : level * 16) + 28}
        />}
        </div>
    );
}

function CopyableTextValue({ text, rawText, label }: { text: string; rawText: string; label: string }) {
    const [copyStatus, setCopyStatus] = useState<'idle' | 'copied' | 'failed'>('idle');
    useEffect(() => { setCopyStatus('idle'); }, [rawText]);
    useEffect(() => {
      if (copyStatus !== 'copied') return;
      const timer = window.setTimeout(() => setCopyStatus('idle'), 2500);
      return () => window.clearTimeout(timer);
    }, [copyStatus]);

    return <div className="ie-copyable-text">
      <span className="ie-display-text">{text}</span>
      <div className="ie-text-copy-actions">
        <button
          type="button"
          className="ie-text-copy-button"
          aria-label={`Copy raw ${label}`}
          title="Copy raw value"
          onClick={async (event) => {
            event.stopPropagation();
            try { await navigator.clipboard.writeText(rawText); setCopyStatus('copied'); }
            catch { setCopyStatus('failed'); }
          }}
        >
          {copyStatus === 'copied' ? <Check aria-hidden="true" size={12} /> : <Copy aria-hidden="true" size={12} />}
          <span>{copyStatus === 'copied' ? 'Copied' : 'Copy'}</span>
        </button>
        <span className="ie-text-copy-status" role="status" aria-live="polite">
          {copyStatus === 'copied' ? 'Raw value copied' : copyStatus === 'failed' ? 'Copy failed. Select and copy the text manually.' : ''}
        </span>
      </div>
    </div>;
}

function ByteValue({ text, label }: { text: string; label: string }) {
    const [expanded, setExpanded] = useState(false);
    const [copyStatus, setCopyStatus] = useState<'idle' | 'copied' | 'failed'>('idle');
    const longValue = text.length > 160;
    const compact = text.replace(/[\s:]/g, '').replace(/^0x/i, '');
    const isHex = /^[\da-f]+$/i.test(compact) && compact.length % 2 === 0;
    // Keep collapsed payloads small in the DOM; copying always uses the original value.
    const visibleText = expanded ? text : text.slice(0, 160);
    const visibleCompact = expanded ? compact : compact.slice(0, 160);
    const formatted = isHex ? visibleCompact.replace(/(..)(?=.)/g, '$1 ') : visibleText;
    return <div className="ie-byte-value">
      <div className="ie-byte-toolbar">
        <span>{isHex ? `${compact.length / 2} bytes` : `${text.length} characters`}</span>
        <div>
          {longValue && <button type="button" aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>{expanded ? 'Collapse' : 'Expand all'}</button>}
          <button type="button" aria-label={`Copy full ${label}`} onClick={async () => {
            try { await navigator.clipboard.writeText(text); setCopyStatus('copied'); }
            catch { setCopyStatus('failed'); }
          }}>Copy</button>
        </div>
      </div>
      <pre className={!expanded && longValue ? 'ie-byte-collapsed' : undefined}>{formatted}</pre>
      <span className="ie-copy-status" role="status">{copyStatus === 'copied' ? 'Full value copied' : copyStatus === 'failed' ? 'Copy failed. Select and copy the text manually.' : longValue && !expanded ? 'Preview truncated. Expand to view the full value.' : ''}</span>
    </div>;
}

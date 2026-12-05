import CaptureParameters from './CaptureParameters';
import OperationEditor from './OperationEditor';
import ReadingGroupEditor from './ReadingGroupEditor';
import { DescriptionActions, DescriptionNavigation, FlowDescriptionEditor, FlowNotesReader, StepDescriptions, isFlowDescription } from './FlowDescription';
import { flowNotes, flowSteps, noteScopeLabel } from '../utils/flowContent';
import { useEffect, useState, type ComponentProps } from 'react';
import ReactMarkdown from 'react-markdown';
import type { Components } from 'react-markdown';
import { IENode, MessageStep, TestStep } from '../types/ie';
import { baseFromRole, baseRole } from '../utils/roles';
import { REMARK_PLUGINS, buildSpecViewerUrlFromRef, linkifySpec } from '../utils/markdown';
import { ErrorBoundary } from './ErrorBoundary';
import IERenderer from './ie-renderer/IERenderer';
import { ArrowLeft, Settings, X, ChevronDown, ChevronRight, Info, RotateCcw, Pencil, Check } from 'lucide-react';
import clsx from 'clsx';
import LazyPrismHighlighter from './LazyPrismHighlighter';
import { useAuth } from '../contexts/useAuth';
import { messageDetailRequestId } from '../utils/messageDetailIdentity';
import type { DescriptionPreviewStatus } from '../utils/descriptionPresentation';

interface PropertyPanelProps {
    selectedStep: TestStep | null;
    steps?: TestStep[];
    useInstanceLanes?: boolean;
    onClose: () => void;
    onBackToFlow?: () => void;
    embedded?: boolean;
    onUpdateStep: (id: string, step: TestStep) => void;
    onSelectStep?: (id: string) => void;
    onDeleteStep?: (id: string) => void;
    onDuplicateStep?: (id: string) => void;
    onMoveNote?: (id: string, direction: -1 | 1) => void;
    onAddScopedNote?: (stepId: string, placement: 'steps' | 'between') => void;
    onActiveNoteChange?: (id: string | undefined) => void;
    onRefreshFromTruth?: (stepId: string) => void;
    canRefreshFromTruth?: boolean;
    onLoadMessageDetail?: (messageId: string) => void;
    notesOpen?: boolean;
    notesOwnerId?: string | null;
    notesOwnerTitle?: string;
    onCloseNotes?: () => void;
    onOpenNoteTarget?: (id: string) => void;
    onAddNote?: () => void;
    descriptionPreviewStatus?: DescriptionPreviewStatus;
}

type MarkdownCodeProps = ComponentProps<'code'> & { inline?: boolean; node?: unknown };
type MarkdownLinkProps = ComponentProps<'a'> & { node?: unknown };

export default function PropertyPanel({
  selectedStep,
  steps = [],
  useInstanceLanes = false,
  onClose,
  onBackToFlow,
  embedded = false,
  onUpdateStep,
  onSelectStep, onDeleteStep, onDuplicateStep, onMoveNote, onAddScopedNote, onActiveNoteChange,
  onRefreshFromTruth,
  canRefreshFromTruth,
  onLoadMessageDetail,
  notesOpen = false,
  notesOwnerId,
  notesOwnerTitle = 'Flow notes',
  onCloseNotes,
  onOpenNoteTarget,
  onAddNote,
  descriptionPreviewStatus,
}: PropertyPanelProps) {
    const [isDescriptionOpen, setIsDescriptionOpen] = useState(false);
    const [isEditingMessageName, setIsEditingMessageName] = useState(false);
    const [messageNameDraft, setMessageNameDraft] = useState('');
    const [isEnriching, setIsEnriching] = useState(false);
    const [enrichError, setEnrichError] = useState<string | null>(null);
    const [enrichSuccess, setEnrichSuccess] = useState<string | null>(null);
    const { token, user } = useAuth();
    const isAdmin = user?.role === 'admin';
    const canEnrich = Boolean(token && isAdmin);

    useEffect(() => {
        setIsEditingMessageName(false);
    }, [selectedStep?.id]);

    if (!selectedStep && notesOpen) {
        return <div className="flex h-full min-h-0 min-w-0 flex-col bg-white">
            <div className="flex items-center justify-between border-b border-slate-100 px-4 py-2">
                {onBackToFlow ? <button type="button" aria-label="Back to flow" onClick={onCloseNotes} className="inline-flex items-center gap-1.5 rounded py-1 text-xs text-slate-600 hover:text-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"><ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />Flow</button>
                  : <button type="button" aria-label="Close notes" title="Close notes" onClick={onCloseNotes} className="ml-auto rounded p-1.5 text-slate-500 hover:bg-slate-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"><X className="h-4 w-4" /></button>}
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto p-4">
                <FlowNotesReader steps={steps} ownerId={notesOwnerId} ownerTitle={notesOwnerTitle} onOpenStep={onOpenNoteTarget} onEditNote={onOpenNoteTarget} onAddNote={onAddNote} onActiveNoteChange={onActiveNoteChange} />
            </div>
        </div>;
    }
    if (!selectedStep) {
        return (
            <div className="h-full flex flex-col items-center justify-center text-gray-400 p-8 text-center bg-gray-50/50">
                <Settings className="w-12 h-12 mb-3 opacity-20" />
                <p className="text-sm font-medium">Select a step</p>
            </div>
        );
    }

    if (isFlowDescription(selectedStep)) {
        const notes = flowNotes(steps, selectedStep.procedureInstanceId ?? null);
        const index = notes.findIndex(note => note.id === selectedStep.id);
        return <div className="flex h-full min-h-0 min-w-0 flex-col bg-white" data-description-authoring>
            {!embedded && <header className="flex shrink-0 items-center justify-between gap-3 border-b border-slate-100 bg-slate-50/40 px-4 py-3">
                {onBackToFlow && <button type="button" onClick={onBackToFlow} aria-label="Back to flow" title="Back to flow" className="inline-flex items-center gap-1.5 rounded py-1 text-xs text-slate-600 hover:text-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"><ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />Flow</button>}
                <div className="min-w-0 flex-1">
                    <h2 className="text-sm font-semibold text-slate-800">Description</h2>
                    <p className="mt-0.5 truncate text-[11px] text-slate-500">{noteScopeLabel(selectedStep, steps)}</p>
                </div>
                {!onBackToFlow && <button type="button" onClick={onClose} aria-label="Close" title="Close" className="rounded p-1.5 text-slate-500 hover:bg-slate-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"><X className="h-4 w-4" aria-hidden="true" /></button>}
            </header>}
            {onSelectStep && <div className="shrink-0 border-b border-slate-100 bg-white px-4 py-2">
                <DescriptionNavigation notes={notes} selectedId={selectedStep.id} onSelect={onSelectStep} label="Select note" actions={<DescriptionActions stepId={selectedStep.id} canMoveUp={index > 0} canMoveDown={index < notes.length - 1} onMove={onMoveNote} onDuplicate={onDuplicateStep} onDelete={onDeleteStep} />} />
            </div>}
            <div className="min-h-0 flex-1 overflow-y-auto bg-white px-4 py-5 custom-scrollbar">
                <FlowDescriptionEditor step={selectedStep} steps={steps} useInstanceLanes={useInstanceLanes} onChange={step => onUpdateStep(step.id, step)} previewStatus={descriptionPreviewStatus} />
                {!!selectedStep.children.length && <div className="mt-5 border-t border-slate-100 pt-4"><h3 className="mb-3 text-xs font-medium text-slate-600">Parameters</h3><IERenderer data={selectedStep.children} onDataChange={children => onUpdateStep(selectedStep.id, { ...selectedStep, children })} /></div>}
            </div>
        </div>;
    }

    const title = selectedStep.type === 'message' ? selectedStep.messageName : selectedStep.title;
    const subTitle = selectedStep.type === 'message' ? selectedStep.protocol : selectedStep.annotation ? 'Description' : selectedStep.operation ? 'Flow step' : 'Configuration';

    const messageMeta =
        selectedStep.type === 'message'
            ? (() => {
                  const mandatory = selectedStep.mandatoryIEs?.length || 0;
                  const optional = selectedStep.optionalIEs?.length || 0;
                  const total = mandatory + optional;
                  const state = selectedStep.ieLoadState || (total > 0 ? 'ready' : 'unloaded');
                  const stateLabel = state === 'ready' ? `IE ${mandatory}/${optional}`
                    : state === 'error' && total > 0 ? 'IEs available · refresh failed' : `IE ${state}`;
                  const stateClass =
                      state === 'ready'
                          ? 'text-emerald-700 border-emerald-200 bg-emerald-50'
                          : state === 'loading'
                            ? 'text-blue-700 border-blue-200 bg-blue-50'
                            : state === 'error'
                              ? 'text-red-700 border-red-200 bg-red-50'
                              : 'text-gray-600 border-gray-200 bg-gray-50';

                  const primaryRef = selectedStep.primary_ref;
                  const primaryRefText =
                      primaryRef && typeof primaryRef === 'object'
                          ? String((primaryRef as { ref?: unknown }).ref || '').trim() ||
                            [primaryRef.ts, primaryRef.section || primaryRef.clause, primaryRef.version]
                                .filter(Boolean)
                                .map(String)
                                .join(' ')
                          : '';
                  const primaryRefUrl = buildSpecViewerUrlFromRef(primaryRef);

                  const rawSources = selectedStep.doc?.sources;
                  const sources = Array.isArray(rawSources) ? (rawSources as unknown[]) : [];

                  return {
                      mandatory,
                      optional,
                      total,
                      state,
                      stateLabel,
                      stateClass,
                      messageId: selectedStep.messageId || selectedStep.id,
                      schemaVersion: selectedStep.schema_version,
                      primaryRefText,
                      primaryRefUrl,
                      sources,
                  };
              })()
            : null;

    const handleUpdate = (partialStep: Partial<TestStep>) => {
        onUpdateStep(selectedStep.id, { ...selectedStep, ...partialStep } as TestStep);
    };

    const finishMessageNameEdit = (commit = true) => {
        const next = messageNameDraft.trim();
        if (commit && next && next !== title) handleUpdate({ messageName: next });
        setIsEditingMessageName(false);
    };

    const updateScenarioRoute = (
        key: keyof NonNullable<MessageStep['scenarioRoutingOverride']>,
        value: string,
        commit = false,
    ) => {
        if (selectedStep.type !== 'message' || !selectedStep.capture) return;
        const next = { ...selectedStep.scenarioRoutingOverride };
        if (key === 'source' || key === 'target') {
            const original = key === 'source' ? selectedStep.source : selectedStep.target;
            const previous = next[key] ?? original;
            if (!value.trim() && !commit) next[key] = value;
            else if (!value.trim() || value.trim() === original.trim()) delete next[key];
            else next[key] = value;
            if (value.trim() !== previous.trim()) delete next[key === 'source' ? 'from_role' : 'to_role'];
        } else {
            const original = key === 'from_role' ? selectedStep.from_role || '' : selectedStep.to_role || '';
            if (value === original) delete next[key];
            else next[key] = value;
        }
        handleUpdate({ scenarioRoutingOverride: Object.keys(next).length ? next : undefined });
    };

    const handleMandatoryUpdate = (newIEs: IENode[]) => {
        if (selectedStep.type === 'message') {
            handleUpdate({ mandatoryIEs: newIEs });
        }
    };

    const handleOptionalUpdate = (newIEs: IENode[]) => {
        if (selectedStep.type === 'message') {
            handleUpdate({ optionalIEs: newIEs });
        }
    };

    const handleChildrenUpdate = (newIEs: IENode[]) => {
        if (selectedStep.type === 'generic') {
            handleUpdate({ children: newIEs });
        }
    };

    const comment = selectedStep.type === 'message' ? selectedStep.comment : undefined;
    const markdownComponents = {
        code({ node: _node, inline, className, children, ref: _ref, ...props }: MarkdownCodeProps) {
            const match = /language-(\w+)/.exec(className || '');
            const content = String(children).replace(/\n$/, '');
            return !inline && match ? (
                <LazyPrismHighlighter
                    code={content}
                    language={match[1]}
                    theme="one-light"
                    customStyle={{ margin: 0, borderRadius: '0.5rem', fontSize: '0.8rem' }}
                />
            ) : (
                <code {...props} className={className}>
                    {children}
                </code>
            );
        },
        a: ({ node: _node, href, ...props }: MarkdownLinkProps) => (
            <a href={href} target="_blank" rel="noopener" className="text-blue-600 hover:underline" {...props} />
        )
    } satisfies Components;

    // Helper to filter rolesets based on base node
    const isCapturedMessage = selectedStep.type === 'message' && Boolean(selectedStep.capture);
    const scenarioRoute = selectedStep.type === 'message' ? selectedStep.scenarioRoutingOverride : undefined;
    const rawSource = selectedStep.type === 'message' ? (selectedStep.source || 'UE') : '';
    const rawTarget = selectedStep.type === 'message' ? (selectedStep.target || 'gNB') : '';
    const routeSource = isCapturedMessage ? scenarioRoute?.source ?? rawSource : rawSource;
    const routeTarget = isCapturedMessage ? scenarioRoute?.target ?? rawTarget : rawTarget;
    const routeFromRole = selectedStep.type === 'message'
        ? isCapturedMessage
            ? scenarioRoute?.from_role ?? (scenarioRoute?.source ? '' : selectedStep.from_role || '')
            : selectedStep.from_role || ''
        : '';
    const routeToRole = selectedStep.type === 'message'
        ? isCapturedMessage
            ? scenarioRoute?.to_role ?? (scenarioRoute?.target ? '' : selectedStep.to_role || '')
            : selectedStep.to_role || ''
        : '';
    const sourceNode = useInstanceLanes 
        ? (selectedStep.type === 'message'
            ? (baseFromRole(routeFromRole) || baseRole(routeSource, selectedStep.roleset) || routeSource)
            : rawSource)
        : (selectedStep.type === 'message' ? baseRole(routeSource, selectedStep.roleset) : rawSource);
    const targetNode = useInstanceLanes 
        ? (selectedStep.type === 'message'
            ? (baseFromRole(routeToRole) || baseRole(routeTarget, selectedStep.roleset) || routeTarget)
            : rawTarget)
        : (selectedStep.type === 'message' ? baseRole(routeTarget, selectedStep.roleset) : rawTarget);

    const getRoles = (baseNode: string) => {
        if (selectedStep.type !== 'message' || !selectedStep.roleset) return { recommended: [], others: [] };
        
        const recommended: string[] = [];
        const others: string[] = [];
        
        selectedStep.roleset.forEach(role => {
            // Check if role starts with baseNode (e.g. "MME" matches "MME$A", "MME$B")
            // We use startsWith to be inclusive, but could be stricter with baseNode + '$'
            if (role.startsWith(baseNode)) {
                recommended.push(role);
            } else {
                others.push(role);
            }
        });
        
        return { recommended, others };
    };

    const sourceRoles = getRoles(sourceNode);
    const targetRoles = getRoles(targetNode);

    const handleEnrich = async () => {
        if (selectedStep.type !== 'message' || !selectedStep.messageId) return;
        if (!token) {
            setEnrichError('Sign in is required to enrich message details.');
            return;
        }
        if (!canEnrich) {
            setEnrichError('Admin access is required to enrich message details.');
            return;
        }
        setIsEnriching(true);
        setEnrichError(null);
        setEnrichSuccess(null);
        try {
             await fetch('/api/messages/ai/enrich', {
                 method: 'POST',
                 headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
                 body: JSON.stringify({ id: selectedStep.messageId }),
             }).then(async (res) => {
                 if (!res.ok) {
                     const body = await res.json().catch(() => ({}));
                     throw new Error(body.message || `Enrich failed (${res.status})`);
                 }
             });
            setEnrichSuccess('Enriched. Reloading the truth library…');
             // Trigger library reload
             if (typeof window !== 'undefined') {
                 const ev = new CustomEvent('refresh-message-library');
                 window.dispatchEvent(ev);
             }
        } catch (e) {
            console.warn('Failed to enrich message', e);
            setEnrichError(e instanceof Error ? e.message : String(e));
        } finally {
            setIsEnriching(false);
        }
    };

    return (
        <div className="h-full min-h-0 min-w-0 flex flex-col bg-white">
            {/* Header */}
            <div className="px-6 py-4 border-b border-gray-100 flex items-start justify-between bg-white shrink-0">
                <div className="min-w-0 flex-1">
                    <div className="group flex min-w-0 items-center gap-1.5">
                      {selectedStep.type === 'message' && isEditingMessageName ? (
                        <>
                          <input
                            type="text"
                            aria-label="Message name"
                            autoFocus
                            value={messageNameDraft}
                            onChange={(event) => setMessageNameDraft(event.target.value)}
                            onBlur={() => finishMessageNameEdit()}
                            onKeyDown={(event) => {
                              if (event.key === 'Enter') {
                                event.preventDefault();
                                event.currentTarget.blur();
                              }
                              if (event.key === 'Escape') {
                                event.preventDefault();
                                finishMessageNameEdit(false);
                              }
                            }}
                            className="min-w-0 flex-1 border-0 border-b border-blue-400 bg-transparent p-0 text-lg font-semibold text-gray-900 outline-none focus:ring-0"
                          />
                          <button
                            type="button"
                            aria-label="Finish editing name"
                            title="Done"
                            onMouseDown={(event) => event.preventDefault()}
                            onClick={() => finishMessageNameEdit()}
                            className="shrink-0 rounded p-1 text-gray-400 hover:bg-gray-100 hover:text-gray-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/30"
                          ><Check className="h-3.5 w-3.5" /></button>
                          <button
                            type="button"
                            aria-label="Cancel name edit"
                            title="Cancel"
                            onMouseDown={(event) => event.preventDefault()}
                            onClick={() => finishMessageNameEdit(false)}
                            className="shrink-0 rounded p-1 text-gray-400 hover:bg-gray-100 hover:text-gray-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/30"
                          ><X className="h-3.5 w-3.5" /></button>
                        </>
                      ) : (
                        <>
                          <h2 className="min-w-0 break-words text-lg font-semibold leading-snug text-gray-900 [overflow-wrap:anywhere]">{title}</h2>
                          {selectedStep.type === 'message' && <button
                            type="button"
                            aria-label="Edit message name"
                            title="Edit message name"
                            onClick={() => {
                              setMessageNameDraft(selectedStep.messageName);
                              setIsEditingMessageName(true);
                            }}
                            className="shrink-0 rounded p-1 text-gray-300 opacity-0 transition-opacity hover:bg-gray-100 hover:text-gray-600 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/30 group-hover:opacity-100"
                          ><Pencil className="h-3 w-3" /></button>}
                        </>
                      )}
                    </div>
                            <div className="mt-1 flex flex-wrap items-center gap-2">
                                <span className="text-xs font-medium px-2 py-0.5 bg-blue-50 text-blue-700 rounded-full">
                                    {subTitle}
                                </span>
                                {!isFlowDescription(selectedStep) && <span className="text-xs text-gray-400">Step {steps.length ? flowSteps(steps).findIndex(step => step.id === selectedStep.id) + 1 : selectedStep.stepNumber}</span>}
                        {selectedStep.type === 'message' && selectedStep.docStatus && (
                            <span className={clsx(
                                'text-xs font-semibold px-2 py-0.5 rounded-full border',
                                selectedStep.docStatus === 'stub' || selectedStep.docStatus === 'stub_invalid'
                                    ? 'text-orange-700 border-orange-200 bg-orange-50'
                                    : 'text-green-700 border-green-200 bg-green-50'
                            )}>
                                {selectedStep.docStatus}
                            </span>
                        )}
                        {selectedStep.type === 'message' && selectedStep.librarySource && (
                            <span className="text-[11px] text-gray-500 px-2 py-0.5 rounded-full bg-gray-100">
                                {selectedStep.librarySource}
                            </span>
                        )}
                        {messageMeta && (
                            <span className={clsx('text-[11px] px-2 py-0.5 rounded-full border', messageMeta.stateClass)}>
                                {messageMeta.stateLabel}
                            </span>
                        )}
                    </div>
                </div>
                <button
                    type="button"
                    onClick={onClose}
                    className="ml-2 shrink-0 text-gray-400 hover:text-gray-600 p-1 hover:bg-gray-100 rounded transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/30 focus-visible:ring-offset-2 focus-visible:ring-offset-white"
                    title="Close"
                    aria-label="Close"
                >
                    <X className="w-5 h-5" />
                </button>
            </div>

            {/* Content */}
            <div className="flex-1 overflow-y-auto custom-scrollbar p-0">
                {/* Description - Collapsible */}
                {comment && (
                    <div className="border-b border-gray-100">
                        <button 
                            onClick={() => setIsDescriptionOpen(!isDescriptionOpen)}
                            className="w-full px-6 py-3 flex items-center justify-between bg-gray-50/50 hover:bg-gray-50 transition-colors text-left"
                        >
                            <div className="flex items-center text-sm font-medium text-gray-700">
                                <Info className="w-4 h-4 mr-2 text-gray-400" />
                                <span>Description & Purpose</span>
                            </div>
                            {isDescriptionOpen ? (
                                <ChevronDown className="w-4 h-4 text-gray-400" />
                            ) : (
                                <ChevronRight className="w-4 h-4 text-gray-400" />
                            )}
                        </button>
                        
                        {isDescriptionOpen && (
                            <div className="px-6 py-4 bg-white text-sm border-t border-gray-100">
                                <ErrorBoundary>
                                    <div className="prose prose-sm max-w-none prose-headings:font-bold prose-headings:text-slate-800 prose-p:text-slate-600 prose-p:leading-relaxed prose-li:text-slate-600 prose-strong:text-slate-900 prose-strong:font-bold prose-code:text-blue-600 prose-code:bg-blue-50 prose-code:px-1 prose-code:rounded prose-pre:bg-slate-800 prose-pre:p-0 prose-pre:rounded-lg">
                                        <ReactMarkdown remarkPlugins={REMARK_PLUGINS} components={markdownComponents}>
                                            {linkifySpec(String(comment || '').replace(/\\n/g, '\n'))}
                                        </ReactMarkdown>
                                    </div>
                                </ErrorBoundary>
                            </div>
                        )}
                    </div>
                )}

                <div className="p-4 space-y-6">
                    {!isFlowDescription(selectedStep) && <StepDescriptions steps={steps} stepId={selectedStep.id} onOpenNote={onSelectStep} onAddNote={onAddScopedNote ? placement => onAddScopedNote(selectedStep.id, placement) : undefined} />}
                    {selectedStep.type === 'message' && !!selectedStep.capture && <ReadingGroupEditor step={selectedStep} steps={steps}
                        onChange={updated => onUpdateStep(selectedStep.id, updated)} onSelectStep={onSelectStep} />}
                    
                    {selectedStep.type === 'message' ? (
                        <>
                            {selectedStep.ieLoadState === 'error' && <div role="alert" className="space-y-2 border-l-2 border-amber-500 bg-amber-50 px-3 py-2 text-xs text-slate-700">
                                <p>{messageMeta && messageMeta.total > 0
                                  ? 'Additional message details could not be loaded. Existing parameters are still available.'
                                  : 'Parameter definitions could not be loaded.'}</p>
                                {selectedStep.ieLoadError && <p className="break-words text-slate-600">{selectedStep.ieLoadError}</p>}
                                {onLoadMessageDetail && messageDetailRequestId(selectedStep) && <button
                                  type="button" onClick={() => onLoadMessageDetail(messageDetailRequestId(selectedStep))}
                                  className="rounded border border-slate-300 bg-white px-2 py-1 text-blue-700 hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
                                >Retry loading message details</button>}
                                {!messageDetailRequestId(selectedStep) && <p>This reference step has no linked Truth definition.</p>}
                            </div>}
                            {messageMeta && (
                                <details key={`metadata-${selectedStep.id}`} className="group border-b border-gray-100">
                                    <summary className="flex cursor-pointer list-none items-center gap-2 rounded px-2 py-2 text-xs text-gray-500 hover:bg-gray-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/30 [&::-webkit-details-marker]:hidden">
                                        <Info className="h-3.5 w-3.5 shrink-0 text-gray-400" />
                                        <span className="flex-1">Truth Metadata</span>
                                        <ChevronRight className="h-3.5 w-3.5 text-gray-400 group-open:rotate-90" />
                                    </summary>
                                    <div className="space-y-2 px-2 pb-3 pt-2 text-xs text-gray-700 [overflow-wrap:anywhere]">
                                        <div>
                                            <span className="font-semibold text-gray-600">Message ID:</span>{' '}
                                            <span className="font-mono">{messageMeta.messageId}</span>
                                        </div>
                                        {messageMeta.schemaVersion !== undefined && messageMeta.schemaVersion !== null && (
                                            <div>
                                                <span className="font-semibold text-gray-600">Schema:</span>{' '}
                                                <span className="font-mono">{String(messageMeta.schemaVersion)}</span>
                                            </div>
                                        )}
                                        {messageMeta.primaryRefText && (
                                            <div>
                                                <span className="font-semibold text-gray-600">Primary Ref:</span>{' '}
                                                {messageMeta.primaryRefUrl ? (
                                                    <a
                                                        href={messageMeta.primaryRefUrl}
                                                        target="_blank"
                                                        rel="noopener"
                                                        className="break-words font-mono text-blue-700 hover:underline"
                                                    >
                                                        {messageMeta.primaryRefText}
                                                    </a>
                                                ) : (
                                                    <span className="font-mono break-words">{messageMeta.primaryRefText}</span>
                                                )}
                                            </div>
                                        )}
                                        {messageMeta.sources.length > 0 ? (
                                            <div className="pt-1">
                                                <div className="font-semibold text-gray-600">Sources:</div>
                                                <div className="mt-1 space-y-1">
                                                    {messageMeta.sources.slice(0, 6).map((src, idx) => {
                                                        if (!src || typeof src !== 'object' || Array.isArray(src)) {
                                                            return (
                                                                <div key={idx} className="text-gray-600">
                                                                    {String(src)}
                                                                </div>
                                                            );
                                                        }
                                                        const rec = src as Record<string, unknown>;
                                                        const clauseTitle = String((rec.clause_title || '') as string).trim();
                                                        const referenceScope = String((rec.reference_scope || '') as string).trim();
                                                        const parts = [
                                                            rec.ts,
                                                            rec.clause || rec.section,
                                                            clauseTitle ? `title: ${clauseTitle}` : '',
                                                            rec.version,
                                                            rec.release,
                                                            rec.kind,
                                                            referenceScope ? `scope: ${referenceScope}` : '',
                                                        ]
                                                            .filter(Boolean)
                                                            .map(String);
                                                        const url = buildSpecViewerUrlFromRef(rec);
                                                        return (
                                                            <div key={idx} className="text-gray-600">
                                                                {url ? (
                                                                    <a
                                                                        href={url}
                                                                        target="_blank"
                                                                        rel="noopener"
                                                                        className="text-blue-700 hover:underline"
                                                                    >
                                                                        {parts.join(' · ')}
                                                                    </a>
                                                                ) : (
                                                                    parts.join(' · ')
                                                                )}
                                                            </div>
                                                        );
                                                    })}
                                                    {messageMeta.sources.length > 6 && (
                                                        <div className="text-gray-500">…and {messageMeta.sources.length - 6} more</div>
                                                    )}
                                                </div>
                                            </div>
                                        ) : null}
                                        {onRefreshFromTruth && <button
                                            type="button"
                                            onClick={() => onRefreshFromTruth(selectedStep.id)}
                                            disabled={!selectedStep.messageId || !canRefreshFromTruth}
                                            className="inline-flex items-center gap-1.5 rounded py-1 text-xs text-gray-500 hover:text-blue-700 disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/30"
                                            title="Reload this step from the truth library and keep current IE values."
                                        ><RotateCcw className="h-3.5 w-3.5" />Refresh from truth</button>}
                                    </div>
                                </details>
                            )}

                            {/* Source and Target Configuration */}
                            <div className="bg-gray-50/50 p-4 rounded-lg border border-gray-100">
                                <div className="mb-3 flex items-center justify-between gap-2">
                                    <h3 className="text-xs font-bold text-gray-400 uppercase tracking-wider">
                                        Message Flow {useInstanceLanes && <span className="text-blue-600 normal-case ml-1">(Instance Mode)</span>}
                                    </h3>
                                    {isCapturedMessage && scenarioRoute && Object.keys(scenarioRoute).length > 0 && <button
                                        type="button"
                                        onClick={() => handleUpdate({ scenarioRoutingOverride: undefined })}
                                        title="Restore capture route"
                                        aria-label="Restore capture route"
                                        className="inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-1 text-[10px] font-medium text-slate-500 hover:bg-white hover:text-blue-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-400"
                                    ><RotateCcw className="h-3.5 w-3.5" /></button>}
                                </div>
                                {isCapturedMessage && <>
                                    <div className="mb-2 flex min-w-0 items-baseline gap-2 text-[11px] leading-4 text-slate-500">
                                        <span className="shrink-0 font-medium text-slate-400" title="Endpoints below affect the scenario view only; capture records remain unchanged.">Capture</span>
                                        <span className="min-w-0 break-all font-mono">{selectedStep.source || 'Unknown'} → {selectedStep.target || 'Unknown'}</span>
                                    </div>
                                </>}
                                <div className="grid grid-cols-2 gap-4">
                                    <div>
                                        <label className="block text-xs font-medium text-gray-600 mb-1.5">
                                            {useInstanceLanes ? 'Instance Source' : isCapturedMessage ? 'Scenario Source' : 'Source Node'}
                                        </label>
                                        {useInstanceLanes && sourceRoles.recommended.length > 0 ? (
                                            <div className="relative">
                                                <select
                                                    value={isCapturedMessage ? routeFromRole : selectedStep.type === 'message' ? selectedStep.from_role || '' : ''}
                                                    onChange={(e) => isCapturedMessage ? updateScenarioRoute('from_role', e.target.value) : handleUpdate({ from_role: e.target.value })}
                                                    className="w-full px-3 py-2 text-sm bg-white border border-gray-200 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500 transition-all appearance-none cursor-pointer"
                                                >
                                                    <option value="">Default ({sourceNode})</option>
                                                    
                                                    {sourceRoles.recommended.length > 0 && (
                                                        <optgroup label={`Matches ${sourceNode}`}>
                                                            {sourceRoles.recommended.map((role) => (
                                                                <option key={role} value={role}>{role}</option>
                                                            ))}
                                                        </optgroup>
                                                    )}
                                                </select>
                                                <ChevronDown className="absolute right-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400 pointer-events-none" />
                                            </div>
                                        ) : (
                                            <input 
                                                type="text" 
                                                value={useInstanceLanes ? routeFromRole : isCapturedMessage ? routeSource : sourceNode} 
                                                onChange={(e) => {
                                                    if (useInstanceLanes) {
                                                        if (isCapturedMessage) updateScenarioRoute('from_role', e.target.value);
                                                        else handleUpdate({ from_role: e.target.value });
                                                    } else if (isCapturedMessage) updateScenarioRoute('source', e.target.value);
                                                    else handleUpdate({ source: e.target.value });
                                                }}
                                                onBlur={e => { if (isCapturedMessage && !useInstanceLanes) updateScenarioRoute('source', e.currentTarget.value, true); }}
                                                readOnly={useInstanceLanes && !isCapturedMessage}
                                                className={clsx(
                                                    "w-full px-3 py-2 text-sm border border-gray-200 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500 transition-all placeholder-gray-300",
                                                    useInstanceLanes && !isCapturedMessage ? "bg-gray-50 text-gray-500 cursor-not-allowed" : "bg-white"
                                                )}
                                                placeholder={useInstanceLanes ? (selectedStep.type === 'message' ? selectedStep.source || 'Default Source' : 'Default Source') : (sourceNode || 'e.g. UE')}
                                            />
                                        )}
                                        {useInstanceLanes && (
                                            <div className="text-[10px] text-gray-400 mt-1 truncate">
                                                Base Type: {sourceNode}
                                            </div>
                                        )}
                                    </div>
                                    <div>
                                        <label className="block text-xs font-medium text-gray-600 mb-1.5">
                                            {useInstanceLanes ? 'Instance Target' : isCapturedMessage ? 'Scenario Target' : 'Target Node'}
                                        </label>
                                        {useInstanceLanes && targetRoles.recommended.length > 0 ? (
                                            <div className="relative">
                                                <select
                                                    value={isCapturedMessage ? routeToRole : selectedStep.type === 'message' ? selectedStep.to_role || '' : ''}
                                                    onChange={(e) => isCapturedMessage ? updateScenarioRoute('to_role', e.target.value) : handleUpdate({ to_role: e.target.value })}
                                                    className="w-full px-3 py-2 text-sm bg-white border border-gray-200 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500 transition-all appearance-none cursor-pointer"
                                                >
                                                    <option value="">Default ({targetNode})</option>
                                                    
                                                    {targetRoles.recommended.length > 0 && (
                                                        <optgroup label={`Matches ${targetNode}`}>
                                                            {targetRoles.recommended.map((role) => (
                                                                <option key={role} value={role}>{role}</option>
                                                            ))}
                                                        </optgroup>
                                                    )}
                                                </select>
                                                <ChevronDown className="absolute right-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400 pointer-events-none" />
                                            </div>
                                        ) : (
                                            <input 
                                                type="text" 
                                                value={useInstanceLanes ? routeToRole : isCapturedMessage ? routeTarget : targetNode} 
                                                onChange={(e) => {
                                                    if (useInstanceLanes) {
                                                        if (isCapturedMessage) updateScenarioRoute('to_role', e.target.value);
                                                        else handleUpdate({ to_role: e.target.value });
                                                    } else if (isCapturedMessage) updateScenarioRoute('target', e.target.value);
                                                    else handleUpdate({ target: e.target.value });
                                                }}
                                                onBlur={e => { if (isCapturedMessage && !useInstanceLanes) updateScenarioRoute('target', e.currentTarget.value, true); }}
                                                readOnly={useInstanceLanes && !isCapturedMessage}
                                                className={clsx(
                                                    "w-full px-3 py-2 text-sm border border-gray-200 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500 transition-all placeholder-gray-300",
                                                    useInstanceLanes && !isCapturedMessage ? "bg-gray-50 text-gray-500 cursor-not-allowed" : "bg-white"
                                                )}
                                                placeholder={useInstanceLanes ? (selectedStep.type === 'message' ? selectedStep.target || 'Default Target' : 'Default Target') : (targetNode || 'e.g. AMF')}
                                            />
                                        )}
                                        {useInstanceLanes && (
                                            <div className="text-[10px] text-gray-400 mt-1 truncate">
                                                Base Type: {targetNode}
                                            </div>
                                        )}
                                    </div>
                                </div>
                            </div>

                            {selectedStep.capture && <CaptureParameters key={`capture-${selectedStep.id}`} step={selectedStep} documentationCollapsed />}
                            {/* Mandatory IEs */}
                            {!selectedStep.capture && selectedStep.mandatoryIEs && selectedStep.mandatoryIEs.length > 0 && (
                                <div>
                                    <h3 className="text-xs font-bold text-gray-400 uppercase tracking-wider mb-3 px-2">
                                        Mandatory Parameters
                                    </h3>
                                    <div className="bg-white rounded-lg border border-gray-200 shadow-sm overflow-hidden">
                                        <IERenderer 
                                            data={selectedStep.mandatoryIEs} 
                                            onDataChange={handleMandatoryUpdate}
                                        />
                                    </div>
                                </div>
                            )}

                            {/* Optional IEs */}
                            {!selectedStep.capture && selectedStep.optionalIEs && selectedStep.optionalIEs.length > 0 && (
                                <div>
                                    <h3 className="text-xs font-bold text-gray-400 uppercase tracking-wider mb-3 px-2">
                                        Optional Parameters
                                    </h3>
                                    <div className="bg-white rounded-lg border border-gray-200 shadow-sm overflow-hidden">
                                        <IERenderer 
                                            data={selectedStep.optionalIEs} 
                                            onDataChange={handleOptionalUpdate}
                                        />
                                    </div>
                                </div>
                            )}

                            {(!selectedStep.capture && !selectedStep.mandatoryIEs?.length && !selectedStep.optionalIEs?.length) && (
                                <div className="text-center text-gray-400 py-8 text-sm space-y-2">
                                    {selectedStep.ieLoadState === 'loading' || selectedStep.ieLoadState === 'unloaded' || !selectedStep.ieLoadState ? (
                                      <div>{selectedStep.procedureInstanceId && !selectedStep.messageId
                                        ? 'No parameter definitions are supplied for this reference step.' : 'Loading parameters…'}</div>
                                    ) : selectedStep.ieLoadState === 'error' ? (
                                      <div className="space-y-2">
                                        <div>Failed to load parameters.</div>
                                      </div>
                                    ) : (
                                      <div>{selectedStep.procedureInstanceId && !selectedStep.messageId
                                        ? 'No parameter definitions are supplied for this reference step.' : 'No configurable parameters for this message.'}</div>
                                    )}
                                      {selectedStep.docStatus === 'stub' && selectedStep.messageId && (
                                         <button
                                              onClick={handleEnrich}
                                              disabled={isEnriching || !canEnrich}
                                              className="inline-flex items-center px-3 py-1.5 text-xs font-medium text-white bg-orange-500 hover:bg-orange-600 rounded-md shadow-sm disabled:opacity-60"
                                              title={
                                                !token
                                                  ? 'Sign in as an admin to enrich'
                                                  : !isAdmin
                                                    ? 'Admin access required'
                                                    : undefined
                                              }
                                          >
                                             {isEnriching ? 'Enriching…' : 'Enrich details'}
                                          </button>
                                      )}
                                      {selectedStep.docStatus === 'stub' && selectedStep.messageId && !canEnrich && (
                                        <div className="text-xs text-amber-700">
                                          {!token
                                            ? 'Sign in as an admin to enrich stub messages.'
                                            : 'Admin access is required to enrich stub messages.'}
                                        </div>
                                      )}
                                    {selectedStep.docStatus === 'stub_invalid' && (
                                        <div className="text-xs text-red-500 space-y-1">
                                            <div>Message key validation failed. Fix the key and try again:</div>
                                            {Array.isArray(selectedStep.doc?.validation_errors) && (
                                                <ul className="list-disc list-inside text-left">
                                                    {selectedStep.doc!.validation_errors!.map((err: string, idx: number) => (
                                                        <li key={idx}>{err}</li>
                                                    ))}
                                                </ul>
                                            )}
                                        </div>
                                    )}
                                    {enrichError && (
                                        <div className="text-xs text-red-500">{enrichError}</div>
                                    )}
                                    {enrichSuccess && (
                                        <div className="text-xs text-green-600">{enrichSuccess}</div>
                                    )}
                                </div>
                            )}
                        </>
                    ) : (
                        <div className="space-y-6">
                            <OperationEditor step={selectedStep} steps={steps} onChange={step => onUpdateStep(step.id, step)} />
                            {selectedStep.children.length > 0 && <div>
                            <h3 className="text-xs font-bold text-gray-400 uppercase tracking-wider mb-3 px-2">
                                Parameters
                            </h3>
                            <div className="bg-white rounded-lg border border-gray-200 shadow-sm overflow-hidden">
                                <IERenderer 
                                    data={selectedStep.children} 
                                    onDataChange={handleChildrenUpdate}
                                />
                            </div>
                            </div>}
                        </div>
                    )}

                </div>
            </div>
        </div>
    );
}

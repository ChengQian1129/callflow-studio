import { memo, useState, useEffect, useMemo, useRef } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { retainedVirtualizerOptions } from '../utils/retainedVirtualizer';

import { ArrowRight, ArrowLeft, Check, Activity, Copy, FileText, MoreHorizontal, ArrowUp, ArrowDown, Trash2, ChevronDown, ChevronUp, BookmarkPlus, Pencil, Ungroup, Clock3, SlidersHorizontal, Terminal, Search, X, Route } from 'lucide-react';
import { TestStep, MessageStep, StepOperation } from '../types/ie';
import clsx from 'clsx';
import { findSequenceMatches } from '../utils/buildFlowSearch';
import { findCaptureOrderChanges } from '../utils/captureOrder';
import FlowStepMenu from './FlowStepMenu';
import { isFlowDescription } from './FlowDescription';
import { flowCounts, flowNotes, flowSteps } from '../utils/flowContent';

interface SequenceFlowProps {
    steps: TestStep[];
    selectedStepId: string | null;
    selectedProcedureInstanceId: string | null;
    onSelectStep: (id: string | null) => void;
    onSelectProcedureInstanceId: (id: string | null) => void;
    onReorder: (fromIndex: number, toIndex: number) => void;
    onMoveProcedureRun: (payload: { procedureInstanceId: string; startIndex: number; length: number }, toIndex: number) => void;
    onDropNew: (messageData: MessageStep, index: number) => void;
    onDropProcedure: (payload: { id: string; title: string; steps: TestStep[]; source?: string }, index: number) => void;
    onDetachProcedure: (stepId: string) => void;
    onSaveProcedureInstance: (procedureInstanceId: string) => void;
    onRenameProcedureInstance: (procedureInstanceId: string, title: string) => void;
    onUngroupProcedureInstance: (procedureInstanceId: string) => void;
    onDelete: (id: string) => void;
    onDuplicate: (id: string) => void;
    onAddOperation?: (kind: StepOperation['kind']) => void;
    onOpenNotes?: (procedureInstanceId?: string | null) => void;
    descriptionStepIds?: string[];
}

const SequenceFlow = memo(function SequenceFlow({
    steps,
    selectedStepId,
    selectedProcedureInstanceId,
    onSelectStep,
    onSelectProcedureInstanceId,
    onReorder,
    onMoveProcedureRun,
    onDropNew,
    onDropProcedure,
    onDetachProcedure,
    onSaveProcedureInstance,
    onRenameProcedureInstance,
    onUngroupProcedureInstance,
    onDelete,
    onDuplicate,
    onAddOperation,
    onOpenNotes,
    descriptionStepIds = [],
}: SequenceFlowProps) {

    const [dragOverIndex, setDragOverIndex] = useState<number | null>(null);
    const [activeMenuStepId, setActiveMenuStepId] = useState<string | null>(null);
    const [activeMenuProcedureId, setActiveMenuProcedureId] = useState<string | null>(null);
    const menuRef = useRef<HTMLDivElement>(null);
    const procedureMenuRef = useRef<HTMLDivElement>(null);
    const [collapsedByProcedure, setCollapsedByProcedure] = useState<Record<string, boolean>>({});
    const [renamingProcedureId, setRenamingProcedureId] = useState<string | null>(null);
    const [renameDraft, setRenameDraft] = useState<string>('');
    const renameInputRef = useRef<HTMLInputElement | null>(null);
    const searchInputRef = useRef<HTMLInputElement | null>(null);
    const [searchQuery, setSearchQuery] = useState('');
    const flowRoot = useRef<HTMLDivElement>(null);
    const listRoot = useRef<HTMLDivElement>(null);
    const flowNumbers = useMemo(() => new Map(flowSteps(steps).map((step, index) => [step.id, index + 1])), [steps]);
    const visibleSteps = useMemo(() => steps.flatMap((step, index) => {
        const procedure = step.procedureInstanceId;
        if (isFlowDescription(step) && (!procedure || steps[index - 1]?.procedureInstanceId === procedure)) return [];
        if (procedure && collapsedByProcedure[procedure] && index > 0 && steps[index - 1].procedureInstanceId === procedure) return [];
        return [{ step, index }];
    }), [steps, collapsedByProcedure]);
    const virtualized = visibleSteps.length > 200;
    const virtualizer = useVirtualizer<HTMLDivElement, HTMLDivElement>({
        ...retainedVirtualizerOptions,
        count: virtualized ? visibleSteps.length : 0,
        getScrollElement: () => flowRoot.current?.closest<HTMLDivElement>('[data-build-scroll]') ?? null,
        getItemKey: index => visibleSteps[index].step.id,
        estimateSize: () => 156,
        overscan: 6,
        initialRect: { width: 800, height: 800 },
        scrollMargin: listRoot.current?.offsetTop ?? 80,
    });
    const renderRows = virtualized
        ? virtualizer.getVirtualItems().map(row => ({ ...visibleSteps[row.index], virtualRow: row }))
        : visibleSteps.map(row => ({ ...row, virtualRow: undefined }));
    const searchMatches = useMemo(() => findSequenceMatches(steps, searchQuery), [steps, searchQuery]);
    const selectedMatchIndex = searchMatches.findIndex(match => match.step.id === selectedStepId);
    const captureOrderChanges = useMemo(() => findCaptureOrderChanges(steps), [steps]);
    useEffect(() => {
        if (!virtualized || !selectedStepId) return;
        const index = visibleSteps.findIndex(row => row.step.id === selectedStepId);
        if (index >= 0) virtualizer.scrollToIndex(index, { align: 'auto' });
    }, [selectedStepId, visibleSteps, virtualized]);
    const procedureRunLengths = useMemo(() => {
        const lengths = new Map<number, number>();
        let index = 0;
        while (index < steps.length) {
            const procedureInstanceId = steps[index]?.procedureInstanceId;
            if (!procedureInstanceId) {
                index += 1;
                continue;
            }
            let end = index + 1;
            while (end < steps.length && steps[end]?.procedureInstanceId === procedureInstanceId) {
                end += 1;
            }
            lengths.set(index, end - index);
            index = end;
        }
        return lengths;
    }, [steps]);

    const selectSearchMatch = (direction: -1 | 1) => {
        if (!searchMatches.length) return;
        const start = selectedMatchIndex < 0 ? (direction > 0 ? -1 : 0) : selectedMatchIndex;
        const index = (start + direction + searchMatches.length) % searchMatches.length;
        const match = searchMatches[index];
        const procedureId = match.step.procedureInstanceId;
        if (procedureId && collapsedByProcedure[procedureId]) {
            setCollapsedByProcedure(previous => ({ ...previous, [procedureId]: false }));
        }
        onSelectStep(match.step.id);
    };

    useEffect(() => {
        const handleClickOutside = (event: MouseEvent) => {
            const target = event.target as Node;
            const clickedInStepMenu = Boolean(menuRef.current && menuRef.current.contains(target));
            const clickedInProcedureMenu = Boolean(procedureMenuRef.current && procedureMenuRef.current.contains(target));
            if (!clickedInStepMenu) {
                setActiveMenuStepId(null);
            }
            if (!clickedInProcedureMenu) {
                setActiveMenuProcedureId(null);
            }
        };

        document.addEventListener('mousedown', handleClickOutside);
        return () => {
            document.removeEventListener('mousedown', handleClickOutside);
        };
    }, []);

    useEffect(() => {
        if (!renamingProcedureId) return;
        if (typeof window === 'undefined') return;
        const raf = window.requestAnimationFrame(() => {
            renameInputRef.current?.focus?.();
            renameInputRef.current?.select?.();
        });
        return () => window.cancelAnimationFrame(raf);
    }, [renamingProcedureId]);

    const handleDragStart = (e: React.DragEvent, index: number) => {
        e.dataTransfer.setData('application/step-index', index.toString());
        e.dataTransfer.effectAllowed = 'move';
    };

    const handleDragOver = (e: React.DragEvent, index: number) => {
        e.preventDefault();
        setDragOverIndex(index);
    };

    const handleDrop = (e: React.DragEvent, index: number) => {
        e.preventDefault();
        setDragOverIndex(null);

        const stepIndexStr = e.dataTransfer.getData('application/step-index');
        const procedureRunData = e.dataTransfer.getData('application/procedure-run');
        const procedureData = e.dataTransfer.getData('application/x-procedure');
        const jsonData = e.dataTransfer.getData('application/json');

        if (procedureRunData) {
            try {
                const payload = JSON.parse(procedureRunData) as { procedureInstanceId: string; startIndex: number; length: number };
                if (payload?.procedureInstanceId && Number.isFinite(payload.startIndex) && Number.isFinite(payload.length)) {
                    onMoveProcedureRun(payload, index);
                }
            } catch (err) {
                console.error('Failed to parse dropped procedure data', err);
            }
        } else if (procedureData) {
            try {
                const payload = JSON.parse(procedureData) as { id: string; title: string; steps: TestStep[]; source?: string };
                if (payload?.id && payload?.title && Array.isArray(payload.steps)) {
                    onDropProcedure(payload, index);
                }
            } catch (err) {
                console.error('Failed to parse dropped procedure payload', err);
            }
        } else if (stepIndexStr) {
            // Reordering existing step
            const fromIndex = parseInt(stepIndexStr, 10);
            if (!isNaN(fromIndex) && fromIndex !== index) {
                onReorder(fromIndex, index);
            }
        } else if (jsonData) {
            // Dropping new step from sidebar
            try {
                const data = JSON.parse(jsonData);
                onDropNew(data, index);
            } catch (err) {
                console.error('Failed to parse dropped data', err);
            }
        }
    };

    const handleContainerDragOver = (e: React.DragEvent) => {
        e.preventDefault();
    };

    const handleContainerDrop = (e: React.DragEvent) => {
        // If dropped on empty space at bottom, append
        e.preventDefault();
        setDragOverIndex(null);
        
        // Only handle if not handled by a child item (checking event target might be tricky with React synthetic events bubbling)
        // Actually, if we drop on a child, that child's handler fires. Bubbling happens.
        // We can stop propagation in child.
        
        // But if we missed child, this runs.
        const procedureRunData = e.dataTransfer.getData('application/procedure-run');
        const procedureData = e.dataTransfer.getData('application/x-procedure');
        const jsonData = e.dataTransfer.getData('application/json');
        if (procedureRunData) {
            try {
                const payload = JSON.parse(procedureRunData) as { procedureInstanceId: string; startIndex: number; length: number };
                if (payload?.procedureInstanceId && Number.isFinite(payload.startIndex) && Number.isFinite(payload.length)) {
                    onMoveProcedureRun(payload, steps.length);
                    return;
                }
            } catch (err) {
                console.error('Failed to parse dropped procedure data', err);
            }
        }
        if (procedureData) {
            try {
                const payload = JSON.parse(procedureData) as { id: string; title: string; steps: TestStep[]; source?: string };
                if (payload?.id && payload?.title && Array.isArray(payload.steps)) {
                    onDropProcedure(payload, steps.length);
                    return;
                }
            } catch (err) {
                console.error('Failed to parse dropped procedure payload', err);
            }
        }
        if (jsonData) {
             try {
                const data = JSON.parse(jsonData);
                onDropNew(data, steps.length);
            } catch (err) { console.error(err); }
        }
    };

    return (
        <div ref={flowRoot}
            className="relative py-8 px-4 font-sans min-h-[500px]"
            onDragOver={handleContainerDragOver}
            onDrop={handleContainerDrop}
            onClick={(event) => {
                if (event.target !== event.currentTarget) return;
                onSelectStep(null);
                onSelectProcedureInstanceId(null);
            }}
        >
            {/* Timeline Line */}
            <div className="absolute left-[31px] top-0 bottom-0 w-px bg-slate-200" />

            {(onOpenNotes || onAddOperation || steps.length > 24) && <div className="sticky top-0 z-40 mb-3 ml-10 mr-2 flex items-center justify-end gap-2">
            {steps.length > 24 && <div role="search" aria-label="Find flow steps" className="flex min-w-0 flex-1 items-center gap-2 rounded-lg border border-slate-200 bg-white/95 px-2.5 py-2 shadow-sm backdrop-blur-sm">
                <Search className="h-4 w-4 shrink-0 text-slate-400" aria-hidden="true" />
                <input
                    ref={searchInputRef}
                    type="search"
                    value={searchQuery}
                    onChange={event => setSearchQuery(event.target.value)}
                    onKeyDown={event => {
                        if (event.key === 'Enter') {
                            event.preventDefault();
                            selectSearchMatch(event.shiftKey ? -1 : 1);
                        } else if (event.key === 'Escape') {
                            setSearchQuery('');
                        }
                    }}
                    placeholder="Search messages, protocols, nodes, or frames"
                    aria-label="Search messages, protocols, nodes, or frames"
                    className="min-w-0 flex-1 bg-transparent text-xs text-slate-700 placeholder:text-slate-400 focus:outline-none"
                />
                {searchQuery && <button type="button" onClick={() => { setSearchQuery(''); searchInputRef.current?.focus(); }} title="Clear search" aria-label="Clear search" className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-slate-400 hover:bg-slate-100 hover:text-slate-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-400">
                    <X className="h-3.5 w-3.5" />
                </button>}
                <span className="min-w-[46px] text-center text-[11px] tabular-nums text-slate-500" aria-live="polite">
                    {searchQuery.trim() ? searchMatches.length ? `${selectedMatchIndex < 0 ? 0 : selectedMatchIndex + 1} / ${searchMatches.length}` : 'No matches' : ''}
                </span>
                <div className="flex items-center gap-0.5">
                    <button type="button" onClick={() => selectSearchMatch(-1)} disabled={!searchMatches.length} title="Previous match" aria-label="Previous match" className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-slate-500 hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-400">
                        <ChevronUp className="h-4 w-4" />
                    </button>
                    <button type="button" onClick={() => selectSearchMatch(1)} disabled={!searchMatches.length} title="Next match" aria-label="Next match" className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-slate-500 hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-400">
                        <ChevronDown className="h-4 w-4" />
                    </button>
                </div>
            </div>}
            {onAddOperation && <FlowStepMenu onAdd={onAddOperation} />}
            </div>}

            {captureOrderChanges.length > 0 && <p role="status" className="relative mb-3 ml-10 mr-2 text-xs leading-5 text-slate-500"
                title="Valid frame numbers are compared within one capture only. Same-frame messages have no order; frame numbers are not compared across captures. Source evidence is unchanged.">
                Scenario order differs from capture · source unchanged
            </p>}

            <div ref={listRoot} className="space-y-0" style={virtualized ? { position: 'relative', height: virtualizer.getTotalSize() } : undefined}>
                {renderRows.map(({ step, index, virtualRow }) => {
                    const procedureInstanceId = step.procedureInstanceId;
                    const prevProcedureInstanceId = index > 0 ? steps[index - 1]?.procedureInstanceId : null;
                    const nextProcedureInstanceId = index < steps.length - 1 ? steps[index + 1]?.procedureInstanceId : null;
                    const isInProcedure = Boolean(procedureInstanceId);
                    const isFirstInProcedure = isInProcedure && procedureInstanceId !== prevProcedureInstanceId;
                    const isLastInProcedure = isInProcedure && procedureInstanceId !== nextProcedureInstanceId;
                    const isSelectedProcedure = Boolean(procedureInstanceId && selectedProcedureInstanceId === procedureInstanceId);
                    const isCollapsed = Boolean(procedureInstanceId && collapsedByProcedure[procedureInstanceId]);
                    const runLength = isFirstInProcedure ? procedureRunLengths.get(index) ?? 1 : 1;
                    const runSteps = isFirstInProcedure ? steps.slice(index, index + runLength) : [];
                    const counts = isFirstInProcedure ? flowCounts(runSteps) : null;
                    const noteCount = isFirstInProcedure ? flowNotes(runSteps).length : 0;
                    const hiddenCount = isFirstInProcedure && isCollapsed ? Math.max(0, runLength - 1) : 0;
                    const bracketColor = isSelectedProcedure ? "bg-blue-300" : "bg-slate-200";
                    const bracketHookColor = isSelectedProcedure ? "bg-blue-400" : "bg-slate-300";

                    if (isInProcedure && isCollapsed && !isFirstInProcedure) {
                        return null;
                    }

                    return (
                        <div key={step.id} data-build-step-id={step.id}
                            data-index={virtualRow?.index}
                            ref={virtualRow ? virtualizer.measureElement : undefined}
                            style={virtualRow ? { position: 'absolute', top: virtualRow.start - virtualizer.options.scrollMargin, left: 0, width: '100%', zIndex: activeMenuStepId === step.id || (isFirstInProcedure && activeMenuProcedureId === procedureInstanceId) ? 40 : undefined } : undefined}>
                            {isFirstInProcedure && procedureInstanceId && (
                                <div
                                    className="relative pl-14 pt-3 pb-1"
                                    draggable
                                    onDragStart={(event) => {
                                        event.dataTransfer.setData(
                                            'application/procedure-run',
                                            JSON.stringify({ procedureInstanceId, startIndex: index, length: runLength }),
                                        );
                                        event.dataTransfer.effectAllowed = 'move';
                                    }}
                                    onDragOver={(event) => {
                                        event.preventDefault();
                                        setDragOverIndex(index);
                                    }}
                                    onDrop={(event) => {
                                        event.stopPropagation();
                                        handleDrop(event, index);
                                    }}
                                    onClick={(event) => {
                                        event.stopPropagation();
                                        onSelectProcedureInstanceId(procedureInstanceId);
                                    }}
                                    role="button"
                                    tabIndex={0}
                                    onKeyDown={(event) => {
                                        if (event.key === 'Enter' || event.key === ' ') {
                                            event.preventDefault();
                                            onSelectProcedureInstanceId(procedureInstanceId);
                                        }
                                    }}
                                    aria-pressed={isSelectedProcedure}
                                >
                                    <div className={clsx("absolute left-[52px] top-0 bottom-0 w-px", bracketColor)} />
                                    <div className={clsx("absolute left-[52px] top-0 w-3 h-px", bracketHookColor)} />
                                    <div
                                        className={clsx(
                                            "ml-2 rounded-xl border px-3 py-2 flex items-center justify-between transition-colors",
                                            isSelectedProcedure
                                                ? "bg-blue-50 border-blue-200 text-blue-800"
                                                : "bg-white/60 border-slate-200 text-slate-700 hover:bg-white",
                                        )}
                                    >
                                        <div className="flex items-center gap-2 min-w-0">
                                            <button
                                                type="button"
                                                className={clsx(
                                                    "shrink-0 rounded-md p-1 transition-colors",
                                                    isSelectedProcedure
                                                        ? "text-blue-700 hover:bg-blue-100"
                                                        : "text-slate-500 hover:bg-slate-100",
                                                )}
                                                onClick={(event) => {
                                                    event.stopPropagation();
                                                    setCollapsedByProcedure((prev) => ({
                                                        ...prev,
                                                        [procedureInstanceId]: !prev[procedureInstanceId],
                                                    }));
                                                }}
                                                aria-label={isCollapsed ? "Expand procedure" : "Collapse procedure"}
                                            >
                                                <ChevronDown
                                                    className={clsx(
                                                        "h-4 w-4 transition-transform",
                                                        isCollapsed ? "-rotate-90" : "rotate-0",
                                                    )}
                                                />
                                            </button>
                                            <div className="min-w-0">
                                                {renamingProcedureId === procedureInstanceId ? (
                                                    <input
                                                        ref={renameInputRef}
                                                        className="w-full rounded-md border border-blue-200 bg-white px-2 py-1 text-sm font-semibold text-slate-900 shadow-sm focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
                                                        value={renameDraft}
                                                        onChange={(e) => setRenameDraft(e.target.value)}
                                                        onKeyDown={(event) => {
                                                            if (event.key === 'Escape') {
                                                                event.preventDefault();
                                                                setRenamingProcedureId(null);
                                                                setRenameDraft('');
                                                                return;
                                                            }
                                                            if (event.key === 'Enter') {
                                                                event.preventDefault();
                                                                const next = renameDraft.trim();
                                                                if (next) {
                                                                    onRenameProcedureInstance(procedureInstanceId, next);
                                                                }
                                                                setRenamingProcedureId(null);
                                                                setRenameDraft('');
                                                            }
                                                        }}
                                                        onBlur={() => {
                                                            const next = renameDraft.trim();
                                                            if (next) {
                                                                onRenameProcedureInstance(procedureInstanceId, next);
                                                            }
                                                            setRenamingProcedureId(null);
                                                            setRenameDraft('');
                                                        }}
                                                        aria-label="Rename procedure"
                                                    />
                                                ) : (
                                                    <div className="truncate text-sm font-semibold">{step.procedureTitle || 'Procedure'}</div>
                                                )}
                                                <div className="text-[11px] text-slate-500">
                                                    {counts?.messages ?? 0} message{counts?.messages === 1 ? '' : 's'}{(counts?.operations ?? 0) > 0 ? ` · ${counts!.operations} operation${counts!.operations === 1 ? '' : 's'}` : ''}{noteCount ? ` · ${noteCount} note${noteCount === 1 ? '' : 's'}` : ''}{step.procedureSource === 'public' ? ' · 3GPP spec' : step.procedureSource ? ` · ${step.procedureSource}` : ''}
                                                </div>
                                            </div>
                                        </div>
                                        <div className="flex items-center gap-2">
                                            {onOpenNotes && <button type="button" aria-label={`${noteCount ? 'Open' : 'Add'} notes for ${step.procedureTitle || 'Procedure'}`} title="Procedure notes" className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded text-slate-500 hover:bg-white hover:text-slate-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500" onClick={event => { event.stopPropagation(); onOpenNotes(procedureInstanceId); }}><FileText className="h-4 w-4" aria-hidden="true" /></button>}
                                            {hiddenCount > 0 && (
                                                <span className="text-[11px] font-semibold text-slate-500 bg-white/70 border border-slate-200 rounded-full px-2 py-0.5">
                                                    +{hiddenCount} hidden
                                                </span>
                                            )}
                                            <button
                                                type="button"
                                                className={clsx(
                                                    "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-semibold transition-colors",
                                                    isSelectedProcedure
                                                        ? "border-blue-200 bg-white text-blue-700 hover:bg-blue-50"
                                                        : "border-gray-200 bg-white text-gray-700 hover:bg-gray-50",
                                                )}
                                                onClick={(event) => {
                                                    event.stopPropagation();
                                                    onSaveProcedureInstance(procedureInstanceId);
                                                }}
                                                title="Save this procedure to shelf"
                                                aria-label="Save procedure to shelf"
                                            >
                                                <BookmarkPlus className="h-3.5 w-3.5" />
                                                Save
                                            </button>
                                            <div className="relative">
                                                <button
                                                    type="button"
                                                    className={clsx(
                                                        "rounded-full border px-2 py-0.5 text-[11px] font-semibold transition-colors",
                                                        isSelectedProcedure
                                                            ? "border-blue-200 bg-white text-blue-700 hover:bg-blue-50"
                                                            : "border-gray-200 bg-white text-gray-700 hover:bg-gray-50",
                                                    )}
                                                    onClick={(event) => {
                                                        event.stopPropagation();
                                                        setActiveMenuProcedureId(
                                                            activeMenuProcedureId === procedureInstanceId ? null : procedureInstanceId,
                                                        );
                                                    }}
                                                    aria-label="Procedure actions"
                                                    title="Procedure actions"
                                                >
                                                    <MoreHorizontal className="h-4 w-4" />
                                                </button>
                                                {activeMenuProcedureId === procedureInstanceId && (
                                                    <div
                                                        ref={procedureMenuRef}
                                                        className="absolute right-0 top-8 w-52 rounded-lg border border-gray-200 bg-white py-1 shadow-xl z-50"
                                                        onClick={(event) => event.stopPropagation()}
                                                    >
                                                        <button
                                                            type="button"
                                                            className="w-full px-4 py-2 text-left text-sm hover:bg-gray-50 flex items-center gap-2 text-gray-700"
                                                            onClick={() => {
                                                                setActiveMenuProcedureId(null);
                                                                setRenamingProcedureId(procedureInstanceId);
                                                                setRenameDraft(step.procedureTitle || 'Procedure');
                                                            }}
                                                        >
                                                            <Pencil className="h-4 w-4" />
                                                            Rename
                                                        </button>
                                                        <button
                                                            type="button"
                                                            className="w-full px-4 py-2 text-left text-sm hover:bg-red-50 flex items-center gap-2 text-red-600"
                                                            onClick={() => {
                                                                setActiveMenuProcedureId(null);
                                                                onUngroupProcedureInstance(procedureInstanceId);
                                                            }}
                                                        >
                                                            <Ungroup className="h-4 w-4" />
                                                            Ungroup
                                                        </button>
                                                    </div>
                                                )}
                                            </div>
                                        </div>
                                    </div>
                                </div>
                            )}
                    {!isFlowDescription(step) && <div 
                        className={clsx(
                            "relative group transition-all duration-200",
                            'pl-14 py-2',
                            dragOverIndex === index ? "pt-12" : "" // Visual gap
                        )}
                        onDragOver={(e) => handleDragOver(e, index)}
                        onDrop={(e) => {
                            e.stopPropagation();
                            handleDrop(e, index);
                        }}
                        draggable
                        onDragStart={(e) => handleDragStart(e, index)}
                    >
                        {isInProcedure && !(step.type === 'generic' && step.annotation) && (
                            <>
                                <div className={clsx("absolute left-[52px] top-0 bottom-0 w-px", bracketColor)} />
                                {isFirstInProcedure && (
                                    <div className={clsx("absolute left-[52px] top-0 w-3 h-px", bracketHookColor)} />
                                )}
                                {isLastInProcedure && !isCollapsed && (
                                    <div className={clsx("absolute left-[52px] bottom-0 w-3 h-px", bracketHookColor)} />
                                )}
                            </>
                        )}

                        {/* Drop Indicator Visual */}
                        {dragOverIndex === index && (
                            <div className="absolute top-0 left-14 right-0 h-10 border-2 border-dashed border-blue-300 rounded-lg bg-blue-50/50 flex items-center justify-center text-blue-400 text-xs font-medium mb-2 mx-2">
                                Drop here to insert
                            </div>
                        )}

                        {/* Timeline Node / Step Number */}
                        {!(step.type === 'generic' && step.annotation) && <div className={clsx(
                            "absolute left-[15px] top-5 w-8 h-8 rounded-full flex items-center justify-center text-xs font-bold border-2 z-10 transition-all duration-200 select-none",
                            selectedStepId === step.id 
                                ? "bg-blue-600 border-white text-white shadow-md scale-110 ring-2 ring-blue-100" 
                                : "bg-white border-slate-200 text-slate-500 group-hover:border-blue-300 group-hover:text-blue-500 group-hover:scale-105"
                        )}>
                            {flowNumbers.get(step.id)}
                        </div>}

                        {/* Content Card */}
                        <div 
                            onClick={() => onSelectStep(step.id)}
                            role="button"
                            tabIndex={0}
                            onKeyDown={(event) => {
                              if (event.key === 'Enter' || event.key === ' ') {
                                event.preventDefault();
                                onSelectStep(step.id);
                              }
                            }}
                            aria-pressed={selectedStepId === step.id}
                            data-description-related={descriptionStepIds.includes(step.id) || undefined}
                            data-sequence-step-id={step.id}
                            aria-label={step.type === 'generic' && step.annotation ? `Description: ${step.title}` : undefined}
                            title={step.type === 'generic' && step.annotation ? `Show description: ${step.title}` : undefined}
                            className={clsx(
                                "relative cursor-pointer transition-all duration-200 ml-2",
                                "rounded-xl border p-3",
                                selectedStepId === step.id 
                                    ? "bg-white border-blue-200 shadow-md ring-1 ring-blue-500/10" 
                                    : "bg-transparent border-transparent hover:bg-white hover:border-slate-200 hover:shadow-sm"
                            )}
                        >
                            <div className="flex items-center justify-between">
                                <div className="flex items-center space-x-3">
                                    {/* Icon Container - Smaller and cleaner */}
                                    {!(step.type === 'generic' && step.annotation) && <div className={clsx(
                                        "w-8 h-8 rounded-lg flex items-center justify-center shrink-0 transition-colors",
                                        step.type === 'message' && step.styleVariant === 'success'
                                            ? "bg-emerald-100/50 text-emerald-600"
                                            : "bg-slate-100 text-slate-500 group-hover:bg-blue-50 group-hover:text-blue-600"
                                    )}>
                                        {step.type === 'generic' ? (
                                            step.operation?.kind === 'wait' ? <Clock3 className="w-4 h-4" /> : step.operation?.kind === 'configuration' ? <SlidersHorizontal className="w-4 h-4" /> : <Terminal className="w-4 h-4" />
                                        ) : step.type === 'message' && step.styleVariant === 'success' ? (
                                            <Check className="w-4 h-4" />
                                        ) : step.type === 'message' && step.direction === 'unknown' ? (
                                            <Activity className="w-4 h-4" />
                                        ) : step.type === 'message' && step.direction === 'uplink' ? (
                                            <ArrowRight className="w-4 h-4" />
                                        ) : (
                                            <ArrowLeft className="w-4 h-4" />
                                        )}
                                    </div>}

                                    {/* Content */}
                                    <div className={step.type === 'generic' && step.annotation ? "hidden" : undefined}>
                                        <div className="flex items-center space-x-2">
                                            <span className={clsx(
                                                "text-[10px] font-bold uppercase tracking-wider",
                                                step.type === 'message' && step.styleVariant === 'success' ? "text-emerald-600" : "text-slate-400"
                                            )}>
                                                {step.type === 'message' ? step.protocol : step.annotation ? 'Description' : step.operation ? `${step.operation.phase === 'precondition' ? 'Precondition · ' : ''}${step.operation.kind === 'wait' ? 'Wait' : step.operation.kind === 'configuration' ? 'Configuration' : 'Action'}${step.operation.target ? ` · ${step.operation.target}` : ''}` : 'System'}
                                            </span>
                                        </div>
                                        <h3 className={clsx(
                                            step.type === 'generic' && step.annotation ? "text-[13px] font-normal leading-relaxed" : "text-sm font-semibold leading-tight",
                                            selectedStepId === step.id ? "text-blue-700" : "text-slate-700"
                                        )}>
                                            {step.type === 'message' ? step.messageName : step.title}
                                        </h3>
                                        {step.type === 'message' && step.scenarioRoutingOverride && <span title="Scenario route override" aria-label="Scenario route override" className="mt-1 inline-flex items-center gap-1 text-[10px] font-medium text-blue-700">
                                            <Route className="h-3 w-3" aria-hidden="true" />
                                            <span>{step.scenarioRoutingOverride.source || step.source} → {step.scenarioRoutingOverride.target || step.target}</span>
                                        </span>}
                                    </div>
                                </div>

                                {/* Right Side Actions/Status */}
                                <div className={clsx(
                                    "relative flex items-center transition-opacity",
                                    selectedStepId === step.id || activeMenuStepId === step.id ? "opacity-100" : "opacity-0 group-hover:opacity-100"
                                )}>
                                    <button
                                        onClick={(e) => {
                                            e.stopPropagation();
                                            setActiveMenuStepId(activeMenuStepId === step.id ? null : step.id);
                                        }}
                                        className={clsx(
                                            "p-1 rounded-md transition-colors",
                                            activeMenuStepId === step.id ? "bg-blue-50 text-blue-600" : "hover:bg-slate-100 text-slate-400 hover:text-slate-600"
                                        )}
                                        aria-label="Step actions"
                                    >
                                        <MoreHorizontal className="w-4 h-4" />
                                    </button>

                                    {/* Dropdown Menu */}
                                    {activeMenuStepId === step.id && (
                                        <div 
                                            ref={menuRef}
                                            className="absolute right-0 top-8 w-48 bg-white rounded-lg shadow-xl border border-gray-200 py-1 z-50"
                                            onClick={(e) => e.stopPropagation()}
                                        >
                                            <button
                                                onClick={() => {
                                                    if (index > 0) onReorder(index, index - 1);
                                                    setActiveMenuStepId(null);
                                                }}
                                                disabled={index === 0}
                                                className="w-full px-4 py-2 text-left text-sm hover:bg-gray-50 flex items-center gap-2 text-gray-700 disabled:opacity-50 disabled:cursor-not-allowed"
                                            >
                                                <ArrowUp className="w-4 h-4" />
                                                Move Up
                                            </button>
                                            <button
                                                onClick={() => {
                                                    if (index < steps.length - 1) onReorder(index, index + 1);
                                                    setActiveMenuStepId(null);
                                                }}
                                                disabled={index === steps.length - 1}
                                                className="w-full px-4 py-2 text-left text-sm hover:bg-gray-50 flex items-center gap-2 text-gray-700 disabled:opacity-50 disabled:cursor-not-allowed"
                                            >
                                                <ArrowDown className="w-4 h-4" />
                                                Move Down
                                            </button>
                                            {step.procedureInstanceId && (
                                                <button
                                                    onClick={() => {
                                                        onDetachProcedure(step.id);
                                                        setActiveMenuStepId(null);
                                                    }}
                                                    className="w-full px-4 py-2 text-left text-sm hover:bg-gray-50 flex items-center gap-2 text-gray-700"
                                                >
                                                    Detach from procedure
                                                </button>
                                            )}
                                            <div className="h-px bg-gray-100 my-1" />
                                            <button
                                                onClick={() => {
                                                    onDuplicate(step.id);
                                                    setActiveMenuStepId(null);
                                                }}
                                                className="w-full px-4 py-2 text-left text-sm hover:bg-gray-50 flex items-center gap-2 text-gray-700"
                                            >
                                                <Copy className="w-4 h-4" />
                                                Duplicate
                                            </button>
                                            <div className="h-px bg-gray-100 my-1" />
                                            <button
                                                onClick={() => {
                                                    onDelete(step.id);
                                                    setActiveMenuStepId(null);
                                                }}
                                                className="w-full px-4 py-2 text-left text-sm hover:bg-red-50 flex items-center gap-2 text-red-600"
                                            >
                                                <Trash2 className="w-4 h-4" />
                                                Delete Step
                                            </button>
                                        </div>
                                    )}
                                </div>
                            </div>
                        </div>
                    </div>}
                            {isFirstInProcedure && procedureInstanceId && isCollapsed && hiddenCount > 0 && (
                                <div
                                    className="relative pl-14 pb-2"
                                    onClick={(event) => {
                                        event.stopPropagation();
                                        onSelectProcedureInstanceId(procedureInstanceId);
                                    }}
                                >
                                    <div className={clsx("absolute left-[52px] top-0 bottom-0 w-px", bracketColor)} />
                                    <div className={clsx("absolute left-[52px] bottom-0 w-3 h-px", bracketHookColor)} />
                                    <button
                                        type="button"
                                        onClick={(event) => {
                                            event.stopPropagation();
                                            setCollapsedByProcedure((prev) => ({
                                                ...prev,
                                                [procedureInstanceId]: false,
                                            }));
                                        }}
                                        className={clsx(
                                            "ml-2 mr-2 rounded-xl border border-dashed px-3 py-2 text-left text-xs",
                                            isSelectedProcedure
                                                ? "bg-blue-50/60 border-blue-200 text-blue-800 hover:bg-blue-50"
                                                : "bg-white/60 border-slate-200 text-slate-600 hover:bg-white",
                                        )}
                                    >
                                        {hiddenCount} steps hidden — click to expand
                                    </button>
                                </div>
                            )}
                        </div>
                    );
                })}
                
                {steps.length === 0 && (
                    <div className="flex flex-col items-center justify-center py-20 text-slate-400 border-2 border-dashed border-slate-200 rounded-xl bg-slate-50/50 mx-4">
                        <Activity className="w-8 h-8 mb-3 opacity-50" />
                        <p className="text-sm font-medium">Drag messages here from the sidebar</p>
                    </div>
                )}
            </div>
        </div>
    );
});

export default SequenceFlow;


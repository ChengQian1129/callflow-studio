import { memo, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, Search, MessageSquare, Layers3, Trash2, MoreHorizontal, Pencil, BookmarkPlus } from 'lucide-react';
import clsx from 'clsx';
import { MessageStep } from '../types/ie';
import { prefetchMessageDetails } from '../utils/dataLoader';
import type { ProcedureLibraryItem, ProcedureShelfItem } from '../types/procedure';

interface SidebarProps {
    library: MessageStep[];
    onAddStep: (step: MessageStep) => void;
    procedures?: ProcedureShelfItem[];
    procedureLibraryOwned?: ProcedureLibraryItem[];
    procedureLibraryPublic?: ProcedureLibraryItem[];
    onInsertProcedure?: (procedure: ProcedureShelfItem) => void;
    onInsertLibraryProcedure?: (procedure: ProcedureLibraryItem) => void;
    onAIReviewLibraryProcedure?: (caseId: number) => void;
    aiReviewLoadingCaseId?: number | null;
    onSubmitLibraryProcedureForReview?: (caseId: number) => void;
    submitReviewLoadingCaseId?: number | null;
    onDeleteProcedure?: (id: string) => void;
    onRenameProcedure?: (id: string, title: string) => void;
    onSaveCurrentCaseToShelf?: () => void;
    onRefreshProcedureLibrary?: () => void;
    procedureLibraryLoading?: boolean;
    procedureLibraryError?: string | null;
    onBrowsePublicProcedures?: () => void;
    onViewSpecProcedure?: () => void;
    className?: string;
}

const Sidebar = memo(function Sidebar({
    library,
    onAddStep,
    procedures = [],
    procedureLibraryOwned = [],
    procedureLibraryPublic = [],
    onInsertProcedure,
    onInsertLibraryProcedure,
    onAIReviewLibraryProcedure,
    aiReviewLoadingCaseId,
    onSubmitLibraryProcedureForReview,
    submitReviewLoadingCaseId,
    onDeleteProcedure,
    onRenameProcedure,
    onSaveCurrentCaseToShelf,
    onRefreshProcedureLibrary,
    procedureLibraryLoading,
    procedureLibraryError,
    onBrowsePublicProcedures,
    onViewSpecProcedure,
    className,
}: SidebarProps) {

    const [searchTerm, setSearchTerm] = useState('');
    const [tab, setTab] = useState<'messages' | 'procedures'>('messages');
    const [activeProcedureMenuId, setActiveProcedureMenuId] = useState<string | null>(null);
    const [renamingProcedureId, setRenamingProcedureId] = useState<string | null>(null);
    const [renameDraft, setRenameDraft] = useState('');
    const renameInputRef = useRef<HTMLInputElement | null>(null);
    const procedureMenuRef = useRef<HTMLDivElement | null>(null);

    useEffect(() => {
        const handler = (event: MouseEvent) => {
            const target = event.target as Node | null;
            if (!target) return;
            if (procedureMenuRef.current && procedureMenuRef.current.contains(target)) return;
            setActiveProcedureMenuId(null);
        };
        document.addEventListener('mousedown', handler);
        return () => document.removeEventListener('mousedown', handler);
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

    const deferredSearchTerm = useDeferredValue(searchTerm);
    const normalizedSearch = deferredSearchTerm.trim().toLowerCase();

    const groupedMessages = useMemo(() => {
        const protocols: Record<string, MessageStep[]> = {};
        const filtered = library.filter((msg) => {
            if (!normalizedSearch) return true;
            const name = (msg.messageName || '').toLowerCase();
            const proto = (msg.protocol || '').toLowerCase();
            return name.includes(normalizedSearch) || proto.includes(normalizedSearch);
        });
        filtered.forEach((msg) => {
            const proto = msg.protocol || 'Other';
            if (!protocols[proto]) protocols[proto] = [];
            protocols[proto].push(msg);
        });
        return Object.entries(protocols)
            .sort((a, b) => a[0].localeCompare(b[0]))
            .map(([proto, msgs]) => ({
                id: proto,
                label: proto,
                count: msgs.length,
                messages: msgs,
            }));
    }, [library, normalizedSearch]);

    const [expandedProtocols, setExpandedProtocols] = useState<Set<string>>(() => new Set());
    const toggleProtocol = useCallback((protoId: string) => {
        setExpandedProtocols((prev) => {
            const next = new Set(prev);
            if (next.has(protoId)) {
                next.delete(protoId);
            } else {
                next.add(protoId);
            }
            return next;
        });
    }, []);

    type MessageRow =
        | { kind: 'group'; protoId: string; label: string; count: number; expanded: boolean }
        | { kind: 'message'; protoId: string; message: MessageStep };

    const rows = useMemo(() => {
        const out: MessageRow[] = [];
        for (const group of groupedMessages) {
            const expanded = Boolean(normalizedSearch) || expandedProtocols.has(group.id);
            out.push({ kind: 'group', protoId: group.id, label: group.label, count: group.count, expanded });
            if (expanded) {
                for (const msg of group.messages) {
                    out.push({ kind: 'message', protoId: group.id, message: msg });
                }
            }
        }
        return out;
    }, [expandedProtocols, groupedMessages, normalizedSearch]);

    const ROW_HEIGHT = 32;
    const OVERSCAN = 12;
    const messagesScrollRef = useRef<HTMLDivElement | null>(null);
    const [scrollTop, setScrollTop] = useState(0);
    const [viewportHeight, setViewportHeight] = useState(0);

    useEffect(() => {
        const el = messagesScrollRef.current;
        if (!el) return;
        const update = () => {
            setViewportHeight(el.clientHeight);
            setScrollTop(el.scrollTop);
        };
        update();
        const observer = new ResizeObserver(update);
        observer.observe(el);
        return () => observer.disconnect();
    }, [tab]);

    const totalHeight = rows.length * ROW_HEIGHT;
    const startIndex = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN);
    const endIndex = Math.min(rows.length, Math.ceil((scrollTop + viewportHeight) / ROW_HEIGHT) + OVERSCAN);
    const visibleRows = rows.slice(startIndex, endIndex);
    const offsetTop = startIndex * ROW_HEIGHT;

    useEffect(() => {
        if (tab !== 'messages') return;
        const ids = visibleRows
            .filter((row): row is { kind: 'message'; protoId: string; message: MessageStep } => row.kind === 'message')
            .map((row) => row.message)
            .filter((msg) => msg.librarySource === 'core' || msg.librarySource === 'ai')
            .map((msg) => msg.id)
            .filter((id) => typeof id === 'string' && id.trim().length > 0);
        prefetchMessageDetails(ids, { max: 8, priority: 'low' });
    }, [tab, visibleRows]);

    const filteredProcedures = useMemo(() => {
        const term = deferredSearchTerm.trim().toLowerCase();

        if (!term) return procedures;
        return procedures.filter((proc) => proc.title.toLowerCase().includes(term));
    }, [procedures, deferredSearchTerm]);


    const filteredLibraryOwned = useMemo(() => {
        const term = deferredSearchTerm.trim().toLowerCase();

        if (!term) return procedureLibraryOwned;
        return procedureLibraryOwned.filter((proc) => proc.title.toLowerCase().includes(term));
    }, [procedureLibraryOwned, deferredSearchTerm]);


    const filteredLibraryPublic = useMemo(() => {
        const term = deferredSearchTerm.trim().toLowerCase();

        if (!term) return procedureLibraryPublic;
        return procedureLibraryPublic.filter((proc) => proc.title.toLowerCase().includes(term));
    }, [procedureLibraryPublic, deferredSearchTerm]);


    return (
        <div className={clsx("flex flex-col bg-gray-50/80 border-r border-gray-200 h-full text-[13px] font-sans", className ?? "w-72")}>
            <div className="px-4 py-4 border-b border-gray-100 bg-transparent">
                <div className="mb-3 grid grid-cols-2 gap-2">
                    <button
                        type="button"
                        onClick={() => setTab('messages')}
                        className={clsx(
                            'flex items-center justify-center gap-2 rounded-md border px-3 py-1.5 text-xs font-semibold transition-colors',
                            tab === 'messages'
                                ? 'border-blue-200 bg-white text-blue-700 shadow-sm'
                                : 'border-gray-200 bg-transparent text-gray-600 hover:bg-white/60',
                        )}
                    >
                        <MessageSquare className="h-3.5 w-3.5" />
                        Messages
                    </button>
                    <button
                        type="button"
                        onClick={() => setTab('procedures')}
                        className={clsx(
                            'flex items-center justify-center gap-2 rounded-md border px-3 py-1.5 text-xs font-semibold transition-colors',
                            tab === 'procedures'
                                ? 'border-blue-200 bg-white text-blue-700 shadow-sm'
                                : 'border-gray-200 bg-transparent text-gray-600 hover:bg-white/60',
                        )}
                    >
                        <Layers3 className="h-3.5 w-3.5" />
                        Procedures
                    </button>
                </div>
                <div className="relative group">
                    <div className="absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-400 group-focus-within:text-accent transition-colors">
                        <Search className="w-3.5 h-3.5" />
                    </div>
                    <input 
                        type="text" 
                        placeholder={tab === 'procedures' ? 'Search procedures...' : 'Search messages...'} 
                        value={searchTerm}
                        onChange={(e) => setSearchTerm(e.target.value)}
                        className="w-full bg-white border border-gray-200 text-gray-800 pl-8 pr-3 py-1.5 placeholder-gray-400 focus:border-blue-500 focus:ring-2 focus:ring-blue-500/10 outline-none h-8 text-xs rounded-md transition-all shadow-sm"
                    />
                </div>
            </div>
            <div
                ref={messagesScrollRef}
                className="flex-1 overflow-y-auto custom-scrollbar pt-3 px-2 pb-10"
                onScroll={(event) => {
                    const el = event.currentTarget;
                    setScrollTop(el.scrollTop);
                }}
            >
                {tab === 'messages' ? (
                    groupedMessages.length === 0 ? (
                        <div className="text-center text-gray-400 mt-10">No messages found</div>
                    ) : (
                        <div style={{ height: totalHeight, position: 'relative' }}>
                            <div style={{ transform: `translateY(${offsetTop}px)` }}>
                                {visibleRows.map((row) => {
                                    if (row.kind === 'group') {
                                        return (
                                            <div key={`group-${row.protoId}`} className="select-none font-medium mb-0.5" style={{ height: ROW_HEIGHT }}>
                                                <button
                                                    type="button"
                                                    className="w-full h-8 flex items-center px-2 cursor-pointer transition-all duration-200 rounded-md text-gray-700 hover:bg-gray-100 hover:text-gray-900 text-left"
                                                    onClick={() => toggleProtocol(row.protoId)}
                                                    aria-expanded={row.expanded}
                                                >
                                                    <span
                                                        className={clsx(
                                                            'mr-2 shrink-0 transition-transform duration-200',
                                                            row.expanded ? 'rotate-0' : '-rotate-90 text-gray-400',
                                                        )}
                                                    >
                                                        <ChevronDown className="w-3.5 h-3.5" />
                                                    </span>
                                                    <span className="truncate font-semibold text-xs uppercase tracking-wide text-gray-500">{row.label}</span>
                                                    <span className="ml-auto text-[10px] text-gray-400 bg-gray-100 px-1.5 rounded-full">{row.count}</span>
                                                </button>
                                            </div>
                                        );
                                    }

                                    const msg = row.message;
                                    const status = msg.docStatus;
                                    const isStub = status === 'stub' || status === 'stub_invalid';
                                    const badgeClass = isStub
                                        ? 'text-orange-600 border-orange-200 bg-orange-50'
                                        : 'text-green-600 border-green-200 bg-green-50';
                                    const validationErrors = msg.doc?.validation_errors;
                                    const ieCountMandatory = msg.mandatoryIEs?.length || 0;
                                    const ieCountOptional = msg.optionalIEs?.length || 0;
                                    const totalIEs = ieCountMandatory + ieCountOptional;
                                    const ieState =
                                        msg.ieLoadState || (totalIEs > 0 ? 'ready' : 'unloaded');
                                    const ieBadgeClass =
                                        ieState === 'ready'
                                            ? 'text-emerald-700 border-emerald-200 bg-emerald-50'
                                            : ieState === 'loading'
                                              ? 'text-blue-700 border-blue-200 bg-blue-50'
                                              : ieState === 'error'
                                                ? 'text-red-700 border-red-200 bg-red-50'
                                                : 'text-gray-600 border-gray-200 bg-gray-50';
                                    const primaryRefText =
                                        msg.primary_ref && typeof msg.primary_ref === 'object'
                                            ? String((msg.primary_ref as { ref?: unknown }).ref || '').trim()
                                            : '';
                                    const tooltipParts: string[] = [];
                                    if (primaryRefText) tooltipParts.push(primaryRefText);
                                    if (Array.isArray(validationErrors) && validationErrors.length) tooltipParts.push(validationErrors.join('; '));
                                    const tooltip = tooltipParts.length ? tooltipParts.join('\n') : undefined;
                                    return (
                                        <div
                                            key={`msg-${msg.id}`}
                                            className="flex items-center h-8 px-2 cursor-pointer transition-all duration-200 rounded-md text-gray-600 hover:bg-white hover:shadow-sm hover:text-blue-600 hover:border-blue-100 border border-transparent group"
                                            style={{ paddingLeft: `${1 * 12 + 8}px`, height: ROW_HEIGHT }}
                                            onClick={() => onAddStep(msg)}
                                            onMouseEnter={() => {
                                                if (msg.librarySource !== 'core' && msg.librarySource !== 'ai') return;
                                                prefetchMessageDetails([msg.id], { max: 1, priority: 'high' });
                                            }}
                                            draggable
                                            onDragStart={(event) => {
                                                event.dataTransfer.setData('application/json', JSON.stringify(msg));
                                                event.dataTransfer.effectAllowed = 'copy';
                                            }}
                                            title={tooltip}
                                            role="button"
                                            tabIndex={0}
                                            onKeyDown={(event) => {
                                                if (event.key === 'Enter' || event.key === ' ') {
                                                    event.preventDefault();
                                                    onAddStep(msg);
                                                }
                                            }}
                                            aria-label={`Add ${msg.messageName}`}
                                        >
                                            <MessageSquare className="w-3.5 h-3.5 mr-2 text-gray-400 group-hover:text-blue-500" />
                                            <span className="truncate text-xs">{msg.messageName}</span>
                                            {status && <span className={`ml-2 text-[10px] px-1.5 rounded border ${badgeClass}`}>{status}</span>}
                                            <span className={clsx('ml-2 text-[10px] px-1.5 rounded border', ieBadgeClass)}>
                                                IE {ieState === 'ready' ? `${ieCountMandatory}/${ieCountOptional}` : ieState}
                                            </span>
                                            <span className="ml-auto opacity-0 group-hover:opacity-100 text-[10px] text-blue-500 font-medium">
                                                + Add
                                            </span>
                                        </div>
                                    );
                                })}
                            </div>
                        </div>
                    )
                ) : (
                    <div className="space-y-2 px-1">
                        {onSaveCurrentCaseToShelf && (
                            <button
                                type="button"
                                className="w-full flex items-center justify-center gap-2 rounded-lg border border-amber-200 bg-white px-3 py-2 text-xs font-semibold text-amber-700 hover:bg-amber-50"
                                onClick={onSaveCurrentCaseToShelf}
                            >
                                <BookmarkPlus className="h-4 w-4" />
                                Save current case to shelf
                            </button>
                        )}
                        {filteredProcedures.length === 0 ? (
                            <div className="text-center text-gray-400 mt-6">No procedures found</div>
                        ) : (
                            filteredProcedures.map((proc) => (
                                <div
                                    key={proc.id}
                                    className="group relative flex items-center justify-between gap-2 rounded-lg border border-gray-200 bg-white/70 px-3 py-2 text-xs text-gray-700 hover:bg-white hover:shadow-sm"
                                    draggable={Boolean(onInsertProcedure)}
                                    onDragStart={(event) => {
                                        if (!onInsertProcedure) return;
                                        event.dataTransfer.setData('application/x-procedure', JSON.stringify(proc));
                                        event.dataTransfer.effectAllowed = 'copy';
                                    }}
                                    onClick={() => {
                                        if (renamingProcedureId === proc.id) return;
                                        onInsertProcedure?.(proc);
                                    }}
                                    role="button"
                                    tabIndex={0}
                                    onKeyDown={(event) => {
                                        if (event.key === 'Enter' || event.key === ' ') {
                                            event.preventDefault();
                                            if (renamingProcedureId === proc.id) return;
                                            onInsertProcedure?.(proc);
                                        }
                                    }}
                                >
                                    <div className="min-w-0">
                                        {renamingProcedureId === proc.id ? (
                                            <input
                                                ref={renameInputRef}
                                                className="w-full rounded-md border border-blue-200 bg-white px-2 py-1 text-xs font-semibold text-slate-900 shadow-sm focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
                                                value={renameDraft}
                                                onChange={(e) => setRenameDraft(e.target.value)}
                                                onClick={(event) => event.stopPropagation()}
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
                                                            onRenameProcedure?.(proc.id, next);
                                                        }
                                                        setRenamingProcedureId(null);
                                                        setRenameDraft('');
                                                    }
                                                }}
                                                onBlur={() => {
                                                    const next = renameDraft.trim();
                                                    if (next) {
                                                        onRenameProcedure?.(proc.id, next);
                                                    }
                                                    setRenamingProcedureId(null);
                                                    setRenameDraft('');
                                                }}
                                                aria-label="Rename shelf procedure"
                                            />
                                        ) : (
                                            <div className="truncate font-semibold text-gray-900">{proc.title}</div>
                                        )}
                                        <div className="mt-0.5 text-[11px] text-gray-500">
                                            {proc.steps.length} steps{proc.source ? ` · ${proc.source}` : ''}
                                        </div>
                                    </div>
                                    <div className="flex items-center gap-1">
                                        {(onDeleteProcedure || onRenameProcedure) && (
                                            <>
                                                <button
                                                    type="button"
                                                    className="rounded-md p-1 text-gray-400 hover:bg-gray-50 hover:text-gray-700 opacity-0 group-hover:opacity-100"
                                                    onClick={(event) => {
                                                        event.stopPropagation();
                                                        setActiveProcedureMenuId(activeProcedureMenuId === proc.id ? null : proc.id);
                                                    }}
                                                    aria-label="Procedure item actions"
                                                    title="Procedure item actions"
                                                >
                                                    <MoreHorizontal className="h-4 w-4" />
                                                </button>
                                                {activeProcedureMenuId === proc.id && (
                                                    <div
                                                        ref={procedureMenuRef}
                                                        className="absolute right-2 top-10 w-52 rounded-lg border border-gray-200 bg-white py-1 shadow-xl z-50"
                                                        onClick={(event) => event.stopPropagation()}
                                                    >
                                                        {onRenameProcedure && (
                                                            <button
                                                                type="button"
                                                                className="w-full px-4 py-2 text-left text-sm hover:bg-gray-50 flex items-center gap-2 text-gray-700"
                                                                onClick={() => {
                                                                    setActiveProcedureMenuId(null);
                                                                    setRenamingProcedureId(proc.id);
                                                                    setRenameDraft(proc.title);
                                                                }}
                                                            >
                                                                <Pencil className="h-4 w-4" />
                                                                Rename
                                                            </button>
                                                        )}
                                                        {onDeleteProcedure && (
                                                            <button
                                                                type="button"
                                                                className="w-full px-4 py-2 text-left text-sm hover:bg-red-50 flex items-center gap-2 text-red-600"
                                                                onClick={() => {
                                                                    setActiveProcedureMenuId(null);
                                                                    onDeleteProcedure(proc.id);
                                                                }}
                                                            >
                                                                <Trash2 className="h-4 w-4" />
                                                                Delete
                                                            </button>
                                                        )}
                                                    </div>
                                                )}
                                            </>
                                        )}
                                    </div>
                                </div>
                            ))
                        )}

                        <div className="mt-3 rounded-lg border border-gray-200 bg-white/60">
                            <div className="flex items-center justify-between px-3 py-2 text-[11px] font-semibold uppercase tracking-wide text-gray-500">
                                <span>Library</span>
                                <div className="flex items-center gap-2">
                                    {onBrowsePublicProcedures && (
                                        <button
                                            type="button"
                                            className="rounded-md border border-blue-200 bg-white px-2 py-1 text-[11px] font-semibold text-blue-700 hover:bg-blue-50"
                                            onClick={onBrowsePublicProcedures}
                                        >
                                            Browse
                                        </button>
                                    )}
                                    {onRefreshProcedureLibrary && (
                                        <button
                                            type="button"
                                            className="rounded-md border border-gray-200 bg-white px-2 py-1 text-[11px] font-semibold text-gray-600 hover:bg-gray-50 disabled:opacity-50"
                                            onClick={onRefreshProcedureLibrary}
                                            disabled={procedureLibraryLoading}
                                        >
                                            {procedureLibraryLoading ? 'Loading...' : 'Refresh'}
                                        </button>
                                    )}
                                </div>
                            </div>
                            <div className="space-y-2 px-2 pb-3">
                                {procedureLibraryError && (
                                    <div className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
                                        {procedureLibraryError}
                                    </div>
                                )}

                                {filteredLibraryOwned.length === 0 && filteredLibraryPublic.length === 0 ? (
                                    <div className="text-center text-gray-400 mt-2 text-xs">
                                        No library procedures. Use "Save as procedure template" when saving a case.
                                    </div>
                                ) : (
                                    <>
                                        {filteredLibraryOwned.length > 0 && (
                                            <div className="pt-1">
                                                <div className="px-1 pb-1 text-[11px] font-semibold text-gray-500">Mine</div>
                                                <div className="space-y-2">
                                                    {filteredLibraryOwned.map((proc) => (
                                                        <LibraryProcedureRow
                                                            key={`owned-${proc.caseId}`}
                                                            proc={proc}
                                                            onInsert={onInsertLibraryProcedure}
                                                            onAIReview={onAIReviewLibraryProcedure}
                                                            aiReviewLoadingCaseId={aiReviewLoadingCaseId}
                                                            onSubmitForReview={onSubmitLibraryProcedureForReview}
                                                            submitReviewLoadingCaseId={submitReviewLoadingCaseId}
                                                        />
                                                    ))}
                                                </div>
                                            </div>
                                        )}
                                        {filteredLibraryPublic.length > 0 && (
                                            <div className="pt-2">
                                                <div className="px-1 pb-1 text-[11px] font-semibold text-gray-500">Public</div>
                                                <div className="space-y-2">
                                                    {filteredLibraryPublic.map((proc) => (
                                                        <LibraryProcedureRow
                                                            key={`public-${proc.caseId}`}
                                                            proc={proc}
                                                            onInsert={onInsertLibraryProcedure}
                                                            onAIReview={onAIReviewLibraryProcedure}
                                                            aiReviewLoadingCaseId={aiReviewLoadingCaseId}
                                                            onSubmitForReview={onSubmitLibraryProcedureForReview}
                                                            submitReviewLoadingCaseId={submitReviewLoadingCaseId}
                                                        />
                                                    ))}
                                                </div>
                                            </div>
                                        )}
                                    </>
                                )}
                            </div>
                        </div>
                        {onViewSpecProcedure && (
                            <div className="mt-3">
                                <button type="button" onClick={onViewSpecProcedure} className="w-full flex items-center justify-center gap-2 rounded-lg border border-blue-200 bg-white px-3 py-2 text-xs font-semibold text-blue-700 hover:bg-blue-50">
                                    Browse Spec Procedures →
                                </button>
                            </div>
                        )}
                    </div>
                )}
            </div>
        </div>
    );
});

export default Sidebar;

function LibraryProcedureRow({

    proc,
    onInsert,
    onAIReview,
    aiReviewLoadingCaseId,
    onSubmitForReview,
    submitReviewLoadingCaseId,
}: {
    proc: ProcedureLibraryItem;
    onInsert?: (procedure: ProcedureLibraryItem) => void;
    onAIReview?: (caseId: number) => void;
    aiReviewLoadingCaseId?: number | null;
    onSubmitForReview?: (caseId: number) => void;
    submitReviewLoadingCaseId?: number | null;
}) {
    const verdict = proc.aiReview?.verdict;
    const score = typeof proc.aiReview?.score === 'number' ? Math.round(proc.aiReview.score) : null;
    const canReview = proc.source === 'custom' && Boolean(onAIReview);
    const isReviewing = Boolean(canReview && aiReviewLoadingCaseId != null && aiReviewLoadingCaseId === proc.caseId);
    const reviewStatus = (proc.reviewStatus || '').trim().toLowerCase();
    const normalizedStatus =
        reviewStatus === 'submitted' || reviewStatus === 'approved' || reviewStatus === 'rejected' || reviewStatus === 'ai_reviewed'
            ? reviewStatus
            : reviewStatus
                ? reviewStatus
                : 'draft';
    const statusBadgeClass =
        normalizedStatus === 'approved'
            ? 'border-green-200 bg-green-50 text-green-700'
            : normalizedStatus === 'submitted'
                ? 'border-purple-200 bg-purple-50 text-purple-700'
                : normalizedStatus === 'rejected'
                    ? 'border-red-200 bg-red-50 text-red-700'
                    : normalizedStatus === 'ai_reviewed'
                        ? 'border-blue-200 bg-blue-50 text-blue-700'
                        : 'border-gray-200 bg-gray-50 text-gray-600';
    const canSubmit =
        proc.source === 'custom' &&
        !proc.isPublic &&
        Boolean(onSubmitForReview) &&
        normalizedStatus !== 'submitted' &&
        normalizedStatus !== 'approved';
    const isSubmitting = Boolean(canSubmit && submitReviewLoadingCaseId != null && submitReviewLoadingCaseId === proc.caseId);
    const badgeClass =
        verdict === 'pass'
            ? 'border-green-200 bg-green-50 text-green-700'
            : verdict === 'needs_fix'
                ? 'border-amber-200 bg-amber-50 text-amber-700'
                : verdict === 'reject'
                    ? 'border-red-200 bg-red-50 text-red-700'
                    : 'border-gray-200 bg-gray-50 text-gray-600';
    return (
        <div
            className="group flex items-center justify-between gap-2 rounded-lg border border-gray-200 bg-white/70 px-3 py-2 text-xs text-gray-700 hover:bg-white hover:shadow-sm"
            draggable={Boolean(onInsert)}
            onDragStart={(event) => {
                if (!onInsert) return;
                event.dataTransfer.setData(
                    'application/x-procedure',
                    JSON.stringify({
                        id: `case-${proc.caseId}`,
                        title: proc.title,
                        steps: proc.steps,
                        source: proc.source,
                    }),
                );
                event.dataTransfer.effectAllowed = 'copy';
            }}
            onClick={() => onInsert?.(proc)}
            role="button"
            tabIndex={0}
            onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    onInsert?.(proc);
                }
            }}
        >
            <div className="min-w-0 flex-1">
                <div className="truncate font-semibold text-gray-800" title={proc.title}>
                    {proc.title}
                </div>
                <div className="mt-0.5 text-[11px] text-gray-500">
                    {proc.isPublic ? `Public${proc.ownerEmail ? ` · ${proc.ownerEmail}` : ''}` : 'Custom'} · {proc.steps.length} steps
                </div>
            </div>
            <div className="flex items-center gap-2">
                <span className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold ${statusBadgeClass}`}>
                    {normalizedStatus.toUpperCase()}
                </span>
                {verdict && (
                    <span className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold ${badgeClass}`}>
                        {verdict.toUpperCase()}
                        {score !== null ? ` · ${score}` : ''}
                    </span>
                )}
                {canSubmit && (
                    <button
                        type="button"
                        className="rounded-md border border-blue-200 bg-white px-2 py-1 text-[11px] font-semibold text-blue-700 hover:bg-blue-50 disabled:opacity-50"
                        disabled={isSubmitting}
                        onClick={(event) => {
                            event.stopPropagation();
                            onSubmitForReview?.(proc.caseId);
                        }}
                        title="Submit for review"
                    >
                        {isSubmitting ? 'Submitting…' : 'Submit'}
                    </button>
                )}
                {canReview && (
                    <button
                        type="button"
                        className="rounded-md border border-gray-200 bg-white px-2 py-1 text-[11px] font-semibold text-gray-600 hover:bg-gray-50 disabled:opacity-50"
                        disabled={isReviewing}
                        onClick={(event) => {
                            event.stopPropagation();
                            onAIReview?.(proc.caseId);
                        }}
                        title="Run AI review"
                    >
                        {isReviewing ? 'Reviewing…' : 'AI Review'}
                    </button>
                )}
            </div>
        </div>
    );
}

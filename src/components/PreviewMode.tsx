import { operationLabel, operationWaitSummary } from '../utils/operationPresentation';
import './operation-preview.css';
import { revealDescriptionAxis } from '../utils/descriptions/description-viewport';
import { readDescriptionScene } from '../utils/descriptions/measured-scene';
import { stableMeasuredScene } from '../utils/descriptions/mixed-description-plan';
import type { Page31Scene } from '../utils/descriptions/page31-plan';
import { canOpenDescriptionField } from '../utils/descriptionFields';
import PreviewCaptureParameters from './PreviewCaptureParameters';
import NasForwarding from './NasForwarding';
import { indexNasForwarding } from '../utils/nasForwarding';
import { exportDiagramViewport } from '../utils/exportDiagramViewport';
import { captureLayoutEdges, isUserPlaneLayoutStep } from '../utils/captureLayout';
import { messagePresentation, type MessagePresentation } from '../utils/messagePresentation';
import { Fragment, lazy, memo, Suspense, useId, useState, useMemo, useRef, useEffect, useLayoutEffect, useCallback, useImperativeHandle, type ReactNode } from 'react';
import { TestStep, MessageStep } from '../types/ie';
import clsx from 'clsx';
import { Info, FileText, MessageSquare, CheckCircle2, ArrowLeft, ArrowRight, ZoomIn, ZoomOut, RotateCcw, GripVertical, X, Download, Maximize2, Minimize2, ChevronDown, ChevronLeft, ChevronRight, Clock3, SlidersHorizontal, Terminal, PanelRightOpen, PanelRightClose, Link2 } from 'lucide-react';
import { orderNodesForSwimlane, parseNodeLabel, type NodeEdge } from '../utils/nodeLayout';
import { createPreviewLayout, createPreviewTextMeasure, MESSAGE_NOTE_HEIGHT, previewRowAt, type PreviewLayoutInput } from '../utils/previewLayout';
import PreviewScenarioMenu, { type PreviewDisplayOption } from './PreviewScenarioMenu';
import type { RecordedScenarioSelection } from './RecordedScenarioControls';
import RecordedBranchComparison, { RecordedBranchSelector, RecordedBranchSummary } from './RecordedBranchComparison';
import PreviewPerspectiveMenu from './PreviewPerspectiveMenu';
import { DescriptionLocationReader, FlowNotesReader, StepDescriptions } from './FlowDescription';
import { flowNotes, isFlowNote, notePlacement, noteStepIds, projectNoteStepIds, resolveDescription, sourceStepIdsForProjectedStep } from '../utils/flowContent';
import { payloadCaptionPosition, payloadSelectionEndpoints, previewIdentity, readingSelectionEndpoints, retainLaneOrder, retainStepSelection, revealLaneInterval } from '../utils/previewContinuity';
import { scpPresentationCounts } from '../utils/scpRelay';
import { usePreviewTransition } from './usePreviewTransition';
import { applyPreviewScenario, DEFAULT_PREVIEW_SCENARIO, isSbiMessage, type PreviewScenarioOptions } from '../utils/previewScenario';
import { derivePreviewPerspectiveOptions, previewMessageEndpoints, projectPreviewPerspective } from '../utils/previewPerspective';
import { previewNodeLabels } from '../utils/previewNodeLabels';
import { previewDiscoveryPairs } from '../utils/previewDiscovery';
import { projectAuthoredReadingGroups, resolvePreviewMessageGroups, type PreviewMessageGroup } from '../utils/previewMessageGroups';
import { createDescriptionPresenter, descriptionBindingKey, descriptionPreviewStatus, inlineMessageNoteKeys, type DescriptionEntry, type DescriptionPresentation, type DescriptionPreviewFeedback } from '../utils/descriptionPresentation';
import DescriptionLayer, { DescriptionSurfaces } from './DescriptionLayer';

const READING_PREFERENCES_KEY = 'callflow.preview.reading.v2';
const SMS_DISCOVERY_PILOT = 'visio-1-1a-sms-activation-c9c39d16563d-m69';
const MESSAGE_GROUP_HEIGHT = 44;

function diagramTextLines(lines: readonly string[]) {
    return lines.map((line, index) => <span className="preview-label-line" key={index}>{line}</span>);
}

function readPreferences() {
    try {
        const value = JSON.parse(localStorage.getItem(READING_PREFERENCES_KEY) || '{}');
        return {
            // 480px matches the original VoNR reading balance. Migrate the
            // temporary 520px default used by the recovery pass, while still
            // respecting deliberate user resizing to other widths.
            width: typeof value.width === 'number' && Number.isFinite(value.width)
                ? Math.max(320, Math.min(1400, value.width === 520 ? 480 : value.width)) : 480,
            fullDecode: value.fullDecode === true,
        };
    } catch { return { width: 480, fullDecode: false }; }
}
const OperationDetail = lazy(() => import('./OperationDetail'));
const PreviewAuthoredFields = lazy(() => import('./PreviewAuthoredFields'));
const MessageDocumentation = lazy(() => import('./MessageDocumentation'));

interface PreviewModeProps {
    steps: TestStep[];
    nodeLabelSteps?: readonly TestStep[];
    declaredNodes?: readonly string[];
    useInstanceLanes: boolean;
    startWithDetailsCollapsed?: boolean;
    compactRecordedDetails?: boolean;
    allowDialogShortcuts?: boolean;
    displayOptions?: PreviewDisplayOption[];
    variantControls?: ReactNode;
    recordedScenario?: RecordedScenarioSelection;
    preferredLaneOrder?: string[];
    initialSelectedStepId?: string;
    /** Explicit entry from Build; reading does not edit the Build selection. */
    readingEntry?: { noteId?: string; stepId?: string; revision: number; returnFocusTo?: HTMLButtonElement;
        inspect?: boolean; fieldPath?: string[]; fieldId?: string; groupId?: string; revealFlow?: boolean; keepPerspective?: boolean; keepFocus?: boolean };
    walkthroughHighlightIds?: ReadonlySet<string>;
    readingViewRef?: React.Ref<PreviewReadingViewHandle>;
    restoreReadingView?: PreviewReadingRestore;
    /** Optional Build companion selection. Preview remains read-only. */
    controlledSelectedStepId?: string | null;
    onSelectStep?: (id: string) => void;
    onSelectSourceStep?: (id: string) => void;
    /** A companion reader may own viewport navigation while selection stays intact. */
    selectionRevealEnabled?: boolean;
    /** Temporarily yield message details to a separate description reader. */
    companionReaderOpen?: boolean;
    onResumeMessageReading?: () => void;
    draftPreview?: boolean;
    activeDescriptionId?: string;
    onSelectDescription?: (id: string) => void;
    onDescriptionPreviewFeedback?: (feedback: DescriptionPreviewFeedback) => void;
    scenarioOptions?: PreviewScenarioOptions;
    onScenarioOptionsChange?: (value: PreviewScenarioOptions) => void;
    sourceOperationAccess?: { publicCaseId: string; token: string };
    publicCaseId?: string;
    onCopyRecording?: () => void;
    onCopyWalkthroughOutlines?: () => void;
    onCopyMessageLink?: (step: MessageStep) => void;
    notesOpen?: boolean;
    onNotesOpenChange?: (open: boolean) => void;
    notesOwnerId?: string | null;
    notesOwnerTitle?: string;
    notesTriggerRef?: React.RefObject<HTMLButtonElement>;
}

export type PreviewReadingView = { restore: (getFocus: () => HTMLElement | null) => void };
export type PreviewReadingViewHandle = { capture: () => PreviewReadingView };
export type PreviewReadingRestore = { view: PreviewReadingView; getFocus: () => HTMLElement | null };

/**
 * TestDriver is a lab control process, not a 3GPP network function. Keep the
 * raw role in evidence and layout matching, but give readers an explicit
 * label wherever a role is presented as UI text.
 */
export function displayNodeRole(role: string | undefined): string {
    if (!role) return '';
    if (role === 'TestDriver') return 'Local trigger (TestDriver)';
    return role;
}

// Helper to determine effective source/target for a step
const getStepNodes = (step: MessageStep) => {
    const [source, target] = previewMessageEndpoints(step, false);
    return { source, target };
};

// Layout constants (Base values)
const BASE_TOP_PADDING = 40;
const MIN_FLOW_VIEWPORT_WIDTH = 320;
const PANEL_RESIZER_WIDTH = 4;
const MIN_DETAILS_PANEL_WIDTH = 400;
const MIN_SOLO_DETAILS_PANEL_WIDTH = 320;
const detailToolbarButton = 'relative inline-flex h-8 w-8 shrink-0 items-center justify-center text-slate-600 enabled:hover:bg-slate-100 enabled:hover:text-slate-900 focus-visible:z-10 focus-visible:-outline-offset-2 disabled:cursor-not-allowed disabled:text-slate-400';
const MIN_PDF_PANEL_WIDTH = 300;

export function shouldUseCompactSpecificationLayout(
    containerWidth: number,
    detailsWidth: number,
    pdfWidth: number,
    detailsVisible: boolean,
): boolean {
    if (containerWidth <= 800) return false;
    // Desktop keeps the original flow / details / specification arrangement.
    // Adapt panel widths first; switch to one reading pane only on small laptops.
    const panelWidth = pdfWidth + PANEL_RESIZER_WIDTH + MIN_FLOW_VIEWPORT_WIDTH
        + (detailsVisible ? Math.max(detailsWidth, MIN_DETAILS_PANEL_WIDTH) + PANEL_RESIZER_WIDTH : 0);
    return containerWidth < panelWidth;
}

function maxSidePanelWidth(containerWidth: number, siblingWidth: number, separatorCount: number, minimum: number): number {
    const spaceForPanel = containerWidth - MIN_FLOW_VIEWPORT_WIDTH - separatorCount * PANEL_RESIZER_WIDTH - siblingWidth;
    return Math.max(minimum, Math.min(containerWidth * 0.8 - siblingWidth, spaceForPanel));
}

const PreviewMode = memo(function PreviewMode({ steps: sourceSteps, nodeLabelSteps, declaredNodes, useInstanceLanes, startWithDetailsCollapsed = false, compactRecordedDetails = false, allowDialogShortcuts = false, displayOptions, variantControls, recordedScenario, preferredLaneOrder, initialSelectedStepId, readingEntry, readingViewRef, restoreReadingView, walkthroughHighlightIds, controlledSelectedStepId, onSelectStep, onSelectSourceStep, selectionRevealEnabled = true, companionReaderOpen = false, onResumeMessageReading, onSelectDescription, onDescriptionPreviewFeedback, draftPreview = false, activeDescriptionId, scenarioOptions: controlledOptions, onScenarioOptionsChange, sourceOperationAccess, publicCaseId, onCopyRecording, onCopyWalkthroughOutlines, onCopyMessageLink, notesOpen: controlledNotesOpen, onNotesOpenChange, notesOwnerId, notesOwnerTitle, notesTriggerRef }: PreviewModeProps) {
    const nodeLabels = useMemo(() => previewNodeLabels(nodeLabelSteps ?? sourceSteps), [nodeLabelSteps, sourceSteps]);
    const displayNode = (node: string | undefined) => displayNodeRole(node ? nodeLabels.get(node) ?? node : node);

    const [localOptions, setLocalOptions] = useState(DEFAULT_PREVIEW_SCENARIO);
    const scenarioOptions = controlledOptions ?? localOptions;
    const routedSteps = useMemo(() => applyPreviewScenario(sourceSteps, scenarioOptions), [sourceSteps, scenarioOptions]);
    const steps = routedSteps;
    const [perspectiveIds, setPerspectiveIds] = useState<string[]>([]);
    const sbiCount = useMemo(() => sourceSteps.filter(step => step.type === 'message' && isSbiMessage(step)).length, [sourceSteps]);
    const scpCounts = useMemo(() => scenarioOptions.useScp ? { retainedScpCount: 0, unresolvedScpCount: 0 }
        : scpPresentationCounts(steps), [steps, scenarioOptions.useScp]);

    const [selectedStepId, setSelectedStepId] = useState<string | null>(() => initialSelectedStepId || null);
    const [explicitlySelectedStepId, setExplicitlySelectedStepId] = useState<string | null>(null);
    const [requestedDetailsVisible, setDetailsVisible] = useState(!startWithDetailsCollapsed);
    const [localNotesOpen, setLocalNotesOpen] = useState(false);
    const localNotesTriggerRef = useRef<HTMLButtonElement>(null);
    const [notesAllOpen, setNotesAllOpen] = useState(false);
    const [preferredNoteId, setPreferredNoteId] = useState<string>();
    const [activeNoteId, setActiveNoteId] = useState<string>();
    const [focusedNoteId, setFocusedNoteId] = useState<string>();
    const [notesSearch, setNotesSearch] = useState({ open: false, query: '' });
    const [descriptionChoice, setDescriptionChoice] = useState<{ bindingKey: string; partKey: string }>();
    useEffect(() => { if (draftPreview) setDescriptionChoice(undefined); }, [draftPreview, activeDescriptionId]);
    const [showDescriptions, setShowDescriptions] = useState(true);
    const descriptionTrigger = useRef<HTMLButtonElement | null>(null);
    const descriptionPart = useRef<{ id: string; key: string }>();
    const suppressSelectionReveal = useRef(false);
    const notesOpen = controlledNotesOpen ?? localNotesOpen;
    const setNotesOpen = useCallback((open: boolean) => {
        setLocalNotesOpen(open);
        onNotesOpenChange?.(open);
    }, [onNotesOpenChange]);
    const notesReturn = useRef<{ detailsVisible: boolean; mobilePane: 'flow' | 'detail'; scrollTop?: number } | null>(null);
    const descriptionReturn = useRef<{ noteId: string; detailsVisible: boolean; mobilePane: 'flow' | 'detail'; scrollTop: number; scrollLeft: number; noteScrollTop: number; allOpen: boolean; focusedNoteId?: string; referenceOrigin?: { selectedId: string | null; explicitId: string | null } } | null>(null);
    const pendingDescriptionLocate = useRef<string>();
    const notesScrollRef = useRef<HTMLDivElement>(null);
    const pendingNoteScroll = useRef<{ id: string; top: number }>();
    const [requestedMobilePane, setMobilePane] = useState<'flow' | 'detail'>('flow');
    const mobilePane = companionReaderOpen ? 'flow' : requestedMobilePane;
    const [compactLanes, setCompactLanes] = useState(() =>
        typeof window !== 'undefined' && window.matchMedia?.('(max-width: 800px)').matches === true,
    );
    const [zoom, setZoom] = useState(1);
    // Retained Build and reading previews share messages, but SVG IDs are document-wide.
    const arrowMarkerNamespace = `preview-arrow-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;
    const containerRef = useRef<HTMLDivElement>(null);
    const [textMetrics, setTextMetrics] = useState(() => ({ family: '"Callflow Sans", sans-serif', measure: createPreviewTextMeasure() }));
    useEffect(() => {
        let cancelled = false;
        const refresh = () => {
            if (cancelled || !containerRef.current) return;
            const family = getComputedStyle(containerRef.current).fontFamily || '"Callflow Sans", sans-serif';
            setTextMetrics({ family, measure: createPreviewTextMeasure() });
        };
        if (document.fonts) void document.fonts.ready.then(refresh);
        return () => { cancelled = true; };
    }, []);
    const [diagramViewport, setDiagramViewport] = useState({ top: 0, height: 800, width: 0 });
    const [diagramLayoutSize, setDiagramLayoutSize] = useState('');
    const measuredDiagramScale = useRef('');
    const [exportingDiagram, setExportingDiagram] = useState(false);
    const [exportNotice, setExportNotice] = useState<string | null>(null);
    const [exportedImage, setExportedImage] = useState<{ url: string; name: string } | null>(null);

    useEffect(() => {
        if (controlledSelectedStepId === undefined) return;
        const projectedId = controlledSelectedStepId
            ? projectNoteStepIds([controlledSelectedStepId], sourceSteps, steps).values().next().value
            : undefined;
        setSelectedStepId(projectedId ?? (controlledSelectedStepId || null));
    }, [controlledSelectedStepId, sourceSteps, steps]);
    useEffect(() => {
        const container = containerRef.current;
        if (!container) return;
        let frame = 0;
        const measure = () => {
            frame = 0;
            // Overscan covers this bucket, avoiding React updates for every pixel.
            const top = Math.floor(container.scrollTop / 128) * 128;
            const height = container.clientHeight || 800;
            const width = container.clientWidth;
            // A mobile details pane temporarily hides the flow. Keep its last
            // measured width rather than reflowing an invisible canvas to 800px.
            setDiagramViewport(previous => {
                if (!width && previous.width) return previous;
                return previous.top === top && previous.height === height && previous.width === width
                    ? previous : { top, height, width };
            });
        };
        const schedule = () => { if (!frame) frame = requestAnimationFrame(measure); };
        measure();
        container.addEventListener('scroll', schedule, { passive: true });
        const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(entries => {
            // Zoom, compact lanes and returning from a hidden mobile pane can
            // settle after the first reveal. Retry once per geometry change;
            // repeated callbacks must leave later manual scrolling alone.
            const canvas = entries.find(entry => entry.target === container.firstElementChild);
            const scale = canvas ? `${canvas.target.getAttribute('data-preview-scale')}:${canvas.target.getAttribute('data-preview-lane-width')}:${canvas.contentRect.width}` : undefined;
            if (canvas && scale && scale !== measuredDiagramScale.current) {
                measuredDiagramScale.current = scale;
                setDiagramLayoutSize(scale);
            }
            schedule();
        });
        observer?.observe(container);
        if (container.firstElementChild) observer?.observe(container.firstElementChild);
        return () => {
            container.removeEventListener('scroll', schedule);
            observer?.disconnect();
            cancelAnimationFrame(frame);
        };
    }, []);
    const recordedScenarioId = recordedScenario?.active.id;
    const recordedComparison = recordedScenario?.set.comparison;
    const recordedDecision = recordedScenario?.scene?.decision;
    const decisionPoint = recordedComparison?.checkpoints.find(point => point.label === recordedDecision?.checkpoint);
    const decisionStepId = recordedScenarioId ? decisionPoint?.readings[recordedScenarioId]?.stepId : undefined;
    const [foldedMessageGroups, setFoldedMessageGroups] = useState<string[]>([SMS_DISCOVERY_PILOT]);
    const scenarioRevision = JSON.stringify([scenarioOptions, perspectiveIds, recordedScenarioId, foldedMessageGroups]);
    const transition = usePreviewTransition(containerRef, scenarioRevision);
    const laneOrder = useRef<{ source: TestStep[]; order: string[] } | null>(null);
    const logicalIdentities = useMemo(() => {
        const identities = new Map<string, string>();
        for (const step of applyPreviewScenario(sourceSteps, { useScp: false })) {
            if (step.type === 'message' && step.capture) for (const id of step.capture.messageIds) {
                identities.set(`${step.capture.captureId}:${id}`, previewIdentity(step));
            }
        }
        return identities;
    }, [sourceSteps]);
    const readingIdentity = (step: TestStep) => logicalIdentities.get(previewIdentity(step)) ?? previewIdentity(step);

    // Panel States
    const [readingPreferences] = useState(readPreferences);
    const [rightPanelWidth, setRightPanelWidth] = useState(readingPreferences.width);
    const [fullDecode, setFullDecode] = useState(readingPreferences.fullDecode);
    const [fieldReveal, setFieldReveal] = useState<{ stepId: string } & ({ path: string[] } | { fieldId: string })>();
    const [readingExpanded, setReadingExpanded] = useState(false);
    const detailScrollRef = useRef<HTMLDivElement>(null);
    const [pdfPanelWidth, setPdfPanelWidth] = useState(500);
    const [pdfPanel, setPdfPanel] = useState<{ isOpen: boolean; url: string }>({ isOpen: false, url: '' });
    const [pdfExpanded, setPdfExpanded] = useState(false);
    const recordedLocateRequest = recordedScenario?.locateRequest;
    const previousRecordedScenarioId = useRef(recordedScenarioId);
    const [comparisonLabel, setComparisonLabel] = useState<string>();
    const comparisonHeadingRef = useRef<HTMLHeadingElement>(null);
    const comparisonShortcutRef = useRef<HTMLButtonElement>(null);
    const comparisonFocus = useRef<'comparison' | 'message' | 'shortcut' | HTMLButtonElement>();
    const comparisonReturn = useRef<{
        trigger: HTMLButtonElement | 'shortcut';
        pane: 'flow' | 'detail';
        detailsVisible: boolean;
        scrollTop: number;
        scrollLeft: number;
        pdf: typeof pdfPanel;
        pdfExpanded: boolean;
    } | null>(null);
    const comparisonScroll = useRef<{ scrollTop: number; scrollLeft: number }>();
    useEffect(() => {
        setPdfExpanded(false);
        setPdfPanel(panel => panel.isOpen ? { isOpen: false, url: '' } : panel);
        setExplicitlySelectedStepId(null);
        if (previousRecordedScenarioId.current !== recordedScenarioId) {
            previousRecordedScenarioId.current = recordedScenarioId;
            pendingDescriptionLocate.current = undefined;
            descriptionReturn.current = null;
            descriptionPart.current = undefined;
            descriptionTrigger.current = null;
            if (notesReturn.current) {
                setMobilePane(notesReturn.current.mobilePane);
                setDetailsVisible(notesReturn.current.detailsVisible);
            }
            notesReturn.current = null;
            suppressSelectionReveal.current = false;
            setPreferredNoteId(undefined);
            setActiveNoteId(undefined);
            setFocusedNoteId(undefined);
            setNotesSearch({ open: false, query: '' });
            setDescriptionChoice(undefined);
            setNotesAllOpen(false);
            setNotesOpen(false);
        }
    }, [recordedScenarioId, setNotesOpen]);
    const pdfPanelRef = useRef<HTMLDivElement>(null);
    const pdfFrameRef = useRef<HTMLIFrameElement>(null);
    const pdfExpandButtonRef = useRef<HTMLButtonElement>(null);
    const specTriggerRef = useRef<HTMLElement | null>(null);
    const pdfCloseButtonRef = useRef<HTMLButtonElement>(null);
    const openSpec = useCallback((url: string) => {
        specTriggerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        const target = new URL(url, window.location.origin);
        if (target.origin === window.location.origin && target.pathname.startsWith(`${import.meta.env.BASE_URL}specs/`) && /\.pdf$/i.test(target.pathname)) {
            const page = new URLSearchParams(target.hash.slice(1)).get('page') || '1';
            url = `${import.meta.env.BASE_URL}spec_viewer.html?${new URLSearchParams({ file: target.pathname, page })}`;
        }
        setPdfPanel({ isOpen: true, url });
    }, []);
    const closeSpec = useCallback(() => {
        setPdfExpanded(false);
        setPdfPanel(panel => ({ ...panel, isOpen: false }));
        const trigger = specTriggerRef.current;
        requestAnimationFrame(() => {
            if (trigger?.isConnected) trigger.focus({ preventScroll: true });
        });
    }, []);

    const previousSelectionRequest = useRef(initialSelectedStepId);
    useEffect(() => {
        const requestedSelectionChanged = previousSelectionRequest.current !== initialSelectedStepId;
        previousSelectionRequest.current = initialSelectedStepId;
        setSelectedStepId(current => {
            if (requestedSelectionChanged && initialSelectedStepId && steps.some(step => step.id === initialSelectedStepId)) return initialSelectedStepId;
            if (current && steps.some(step => step.id === current)) return current;
            return initialSelectedStepId && steps.some(step => step.id === initialSelectedStepId)
                ? initialSelectedStepId
                : null;
        });
    }, [steps, initialSelectedStepId]);

    useEffect(() => {
        if (pdfPanel.isOpen) pdfCloseButtonRef.current?.focus({ preventScroll: true });
    }, [pdfPanel.isOpen]);

    const [activeResizer, setActiveResizer] = useState<'description' | 'pdf' | null>(null);
    const resizeSession = useRef<{
        panel: 'description' | 'pdf';
        pointerId: number;
        handle: HTMLDivElement;
        startX: number;
        startWidth: number;
    } | null>(null);
    const rootRef = useRef<HTMLDivElement>(null);
    const detailHeadingRef = useRef<HTMLHeadingElement>(null);
    const notesHeadingRef = useRef<HTMLHeadingElement>(null);
    const descriptionReaderId = `flow-description-reader-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;
    const paneFocusRequest = useRef<'flow' | 'detail' | null>(null);
    const [previewWidth, setPreviewWidth] = useState(0);
    const notesInSidePane = !draftPreview && !!recordedScenario;
    const dockedNotes = notesOpen && !notesInSidePane && !(previewWidth > 0 && previewWidth <= 800);
    const detailsVisible = !companionReaderOpen && ((notesOpen && !dockedNotes) || (requestedDetailsVisible && (draftPreview ? !!fieldReveal : sourceSteps.some(step => step.type !== 'generic' || !step.annotation) || !!selectedStepId)));

    useEffect(() => {
        const root = rootRef.current;
        if (!root) return;
        const measure = () => { const width = root.getBoundingClientRect().width; if (width > 0) setPreviewWidth(width); };
        measure();
        if (typeof ResizeObserver === 'undefined') {
            window.addEventListener('resize', measure);
            return () => window.removeEventListener('resize', measure);
        }
        const observer = new ResizeObserver(measure);
        observer.observe(root);
        return () => observer.disconnect();
    }, []);

    const pdfWidthForSharedLayout = pdfPanel.isOpen
        ? Math.min(pdfPanelWidth, Math.max(MIN_PDF_PANEL_WIDTH, previewWidth - MIN_FLOW_VIEWPORT_WIDTH - PANEL_RESIZER_WIDTH))
        : 0;
    const minimumDetailsWidth = pdfPanel.isOpen ? MIN_DETAILS_PANEL_WIDTH : MIN_SOLO_DETAILS_PANEL_WIDTH;
    const detailsPanelWidth = Math.min(
        readingExpanded ? Math.min(860, previewWidth * 0.72) : rightPanelWidth,
        pdfPanel.isOpen
            ? maxSidePanelWidth(previewWidth, pdfWidthForSharedLayout, 2, MIN_DETAILS_PANEL_WIDTH)
            : previewWidth * 0.8,
    );
    const compactSpecificationLayout = pdfPanel.isOpen && shouldUseCompactSpecificationLayout(
        previewWidth,
        detailsPanelWidth,
        pdfPanelWidth,
        detailsVisible,
    );
    const effectivePdfPanelWidth = compactSpecificationLayout
        ? Math.min(pdfPanelWidth, Math.max(MIN_PDF_PANEL_WIDTH, previewWidth - MIN_FLOW_VIEWPORT_WIDTH - PANEL_RESIZER_WIDTH))
        : Math.min(pdfPanelWidth, Math.max(MIN_PDF_PANEL_WIDTH, previewWidth - (detailsVisible ? detailsPanelWidth + PANEL_RESIZER_WIDTH * 2 : PANEL_RESIZER_WIDTH) - MIN_FLOW_VIEWPORT_WIDTH));

    // Animate the change in panel geometry with transforms, leaving layout and
    // the iframe mounted at their final size. Dragging always remains immediate.
    const panelRects = useRef(new Map<Element, DOMRect>());
    useLayoutEffect(() => {
        const panels = rootRef.current?.querySelectorAll<HTMLElement>('[data-preview-pane]');
        if (!panels) return;
        const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
        const nextRects = new Map<Element, DOMRect>();
        panels.forEach(panel => {
            panel.getAnimations?.().forEach(animation => animation.cancel());
            const next = panel.getBoundingClientRect();
            const previous = panelRects.current.get(panel);
            nextRects.set(panel, next);
            if (activeResizer || reducedMotion || !panel.animate || !next.width || !next.height) return;
            if (previous?.width && previous.height) {
                const x = previous.left - next.left;
                const y = previous.top - next.top;
                const sx = previous.width / next.width;
                const sy = previous.height / next.height;
                if (Math.abs(x) + Math.abs(y) + Math.abs(sx - 1) + Math.abs(sy - 1) < 0.01) return;
                panel.animate([
                    { transform: `translate(${Math.max(-32, Math.min(32, x))}px, ${Math.max(-16, Math.min(16, y))}px)`, opacity: 0.88 },
                    { transform: 'none', opacity: 1 },
                ], { duration: 260, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' });
            } else {
                panel.animate([{ opacity: 0, transform: 'translateX(12px)' }, { opacity: 1, transform: 'none' }],
                    { duration: 220, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' });
            }
        });
        panelRects.current = nextRects;
    }, [detailsVisible, readingExpanded, pdfPanel.isOpen, pdfExpanded, compactSpecificationLayout, detailsPanelWidth, effectivePdfPanelWidth, activeResizer]);

    useEffect(() => {
        if (!pdfPanel.isOpen) return;
        const exit = () => {
            if (rootRef.current?.closest('[hidden]')) return;
            if (pdfExpanded) {
                setPdfExpanded(false);
                pdfExpandButtonRef.current?.focus({ preventScroll: true });
            } else closeSpec();
        };
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key === 'Escape' && !event.defaultPrevented) { event.preventDefault(); exit(); }
        };
        const onMessage = (event: MessageEvent) => {
            if (event.origin === window.location.origin && event.source === pdfFrameRef.current?.contentWindow
                && event.data?.type === 'callflow:spec-escape') exit();
        };
        window.addEventListener('keydown', onKeyDown);
        window.addEventListener('message', onMessage);
        return () => {
            window.removeEventListener('keydown', onKeyDown);
            window.removeEventListener('message', onMessage);
        };
    }, [pdfPanel.isOpen, pdfExpanded, closeSpec]);

    useEffect(() => {
        if (!pdfExpanded || !pdfPanel.isOpen || !pdfPanelRef.current) return;
        // Keep background controls out of the keyboard order while reading.
        const background: { element: HTMLElement; inert: boolean }[] = [];
        let child: HTMLElement = pdfPanelRef.current;
        while (child.parentElement) {
            for (const sibling of child.parentElement.children) {
                if (sibling !== child && sibling instanceof HTMLElement) {
                    background.push({ element: sibling, inert: sibling.inert });
                    sibling.inert = true;
                }
            }
            child = child.parentElement;
            if (child === document.body) break;
        }
        pdfExpandButtonRef.current?.focus({ preventScroll: true });
        return () => { background.forEach(({ element, inert }) => { element.inert = inert; }); };
    }, [pdfExpanded, pdfPanel.isOpen]);

    useEffect(() => {
        try { localStorage.setItem(READING_PREFERENCES_KEY, JSON.stringify({ width: rightPanelWidth, fullDecode })); }
        catch { /* Reading remains available when storage is disabled. */ }
    }, [rightPanelWidth, fullDecode]);

    useEffect(() => {
        if (typeof window === 'undefined' || !window.matchMedia) return;
        const media = window.matchMedia('(max-width: 800px)');
        const update = () => setCompactLanes(media.matches);
        update();
        media.addEventListener('change', update);
        return () => media.removeEventListener('change', update);
    }, []);

    const startResizing = useCallback((event: React.PointerEvent<HTMLDivElement>, panel: 'description' | 'pdf') => {
        if (event.button !== 0 || resizeSession.current) return;
        event.preventDefault();
        resizeSession.current = {
            panel,
            pointerId: event.pointerId,
            handle: event.currentTarget,
            startX: event.clientX,
            startWidth: panel === 'pdf' ? effectivePdfPanelWidth : detailsPanelWidth,
        };
        if (panel === 'description') setReadingExpanded(false);
        setActiveResizer(panel);
        // Capture keeps the drag in this document when crossing the PDF iframe.
        event.currentTarget.setPointerCapture?.(event.pointerId);
    }, [detailsPanelWidth, effectivePdfPanelWidth]);

    const stopResizing = useCallback((pointerId?: number) => {
        const session = resizeSession.current;
        if (!session || (pointerId !== undefined && pointerId !== session.pointerId)) return;
        resizeSession.current = null;
        if (session.handle.hasPointerCapture?.(session.pointerId)) {
            session.handle.releasePointerCapture(session.pointerId);
        }
        setActiveResizer(null);
    }, []);

    const resize = useCallback((event: PointerEvent) => {
        const session = resizeSession.current;
        if (session && event.pointerId === session.pointerId && rootRef.current) {
            const rootRect = rootRef.current.getBoundingClientRect();
            const newWidth = session.startWidth + session.startX - event.clientX;

            if (session.panel === 'description') {
                const pdfSpace = pdfPanel.isOpen ? effectivePdfPanelWidth : 0;
                const maxWidth = maxSidePanelWidth(rootRect.width, pdfSpace, pdfPanel.isOpen ? 2 : 1, MIN_DETAILS_PANEL_WIDTH);
                setRightPanelWidth(Math.max(MIN_DETAILS_PANEL_WIDTH, Math.min(maxWidth, newWidth)));
            } else {
                const detailsSpace = detailsVisible && !compactSpecificationLayout ? detailsPanelWidth : 0;
                const minimumSiblingWidth = detailsSpace ? MIN_DETAILS_PANEL_WIDTH : 0;
                const maxWidth = maxSidePanelWidth(rootRect.width, minimumSiblingWidth, detailsSpace ? 2 : 1, MIN_PDF_PANEL_WIDTH);
                setPdfPanelWidth(Math.max(MIN_PDF_PANEL_WIDTH, Math.min(maxWidth, newWidth)));
            }
        }
    }, [compactSpecificationLayout, detailsPanelWidth, detailsVisible, effectivePdfPanelWidth, pdfPanel.isOpen]);

    useEffect(() => {
        if (!activeResizer) return;
        const previousCursor = document.body.style.cursor;
        const previousUserSelect = document.body.style.userSelect;
        const onPointerEnd = (event: PointerEvent) => stopResizing(event.pointerId);
        const onBlur = () => stopResizing();
        window.addEventListener('pointermove', resize);
        window.addEventListener('pointerup', onPointerEnd);
        window.addEventListener('pointercancel', onPointerEnd);
        window.addEventListener('blur', onBlur);
        document.body.style.cursor = 'col-resize';
        document.body.style.userSelect = 'none';
        return () => {
            window.removeEventListener('pointermove', resize);
            window.removeEventListener('pointerup', onPointerEnd);
            window.removeEventListener('pointercancel', onPointerEnd);
            window.removeEventListener('blur', onBlur);
            document.body.style.cursor = previousCursor;
            document.body.style.userSelect = previousUserSelect;
        };
    }, [activeResizer, resize, stopResizing]);

    // Derived dimensions based on zoom
    const TOP_PADDING = BASE_TOP_PADDING * zoom;

    // The projection changes only the diagram's reading scope; details keep the complete scenario.
    const perspectiveOptions = useMemo(() => derivePreviewPerspectiveOptions(steps, useInstanceLanes, nodeLabels), [steps, useInstanceLanes, nodeLabels]);
    const availablePerspectiveIds = useMemo(() => new Set(perspectiveOptions.map(option => option.id)), [perspectiveOptions]);
    const activePerspectiveIds = useMemo(() => perspectiveIds.filter(id => availablePerspectiveIds.has(id)), [perspectiveIds, availablePerspectiveIds]);
    useEffect(() => {
        setPerspectiveIds(current => {
            const available = current.filter(id => availablePerspectiveIds.has(id));
            return available.length === current.length ? current : available;
        });
    }, [availablePerspectiveIds]);
    const perspectiveProjection = useMemo(() => projectPreviewPerspective(steps, activePerspectiveIds, useInstanceLanes), [steps, activePerspectiveIds, useInstanceLanes]);
    const viewSteps = useMemo(() => steps.filter(step => perspectiveProjection.visibleStepIds.has(step.id)), [steps, perspectiveProjection]);
    const relatedNoteSteps = useMemo(() => {
        const descriptionId = draftPreview && activeDescriptionId ? activeDescriptionId : notesOpen ? activeNoteId : activeDescriptionId;
        const note = sourceSteps.find(step => step.id === descriptionId);
        if (!isFlowNote(note)) return new Set<string>();
        const resolution = resolveDescription(note, sourceSteps, viewSteps);
        return resolution.status === 'invalid' ? new Set<string>() : new Set([...resolution.renderedTargetIds, ...resolution.renderedBoundaryIds]);
    }, [activeDescriptionId, notesOpen, activeNoteId, sourceSteps, viewSteps, draftPreview]);
    const allMessageSteps = useMemo(() => steps.filter((s): s is MessageStep => s.type === 'message'), [steps]);
    const messageSteps = useMemo(() => viewSteps.filter((s): s is MessageStep => s.type === 'message'), [viewSteps]);
    const allPreconditions = useMemo(() => steps.filter(s => s.type === 'generic' && s.operation?.phase === 'precondition'), [steps]);
    const preconditions = useMemo(() => allPreconditions.filter(step => perspectiveProjection.visibleStepIds.has(step.id)), [allPreconditions, perspectiveProjection]);
    const allTimelineSteps = useMemo(() => steps.filter(s => s.type !== 'generic' || s.operation?.phase !== 'precondition'), [steps]);
    const notesScope = notesAllOpen ? undefined : notesOwnerId;
    const descriptions = useMemo(() => flowNotes(steps, notesScope), [steps, notesScope]);
    const timelineSignals = useMemo(() => allTimelineSteps.filter(step => !isFlowNote(step)), [allTimelineSteps]);
    const visibleSignals = useMemo(() => timelineSignals.filter(step => perspectiveProjection.visibleStepIds.has(step.id)), [timelineSignals, perspectiveProjection]);
    const stepNumbers = useMemo(() => new Map(timelineSignals.map((step, index) => [step.id, index + 1])), [timelineSignals]);
    const messageGroups = useMemo(() => {
        const pairs = previewDiscoveryPairs(compactRecordedDetails && !draftPreview ? timelineSignals : []);
        const authored = projectAuthoredReadingGroups(sourceSteps, timelineSignals);
        const authoredMembers = new Set(authored.flatMap(group => group.memberIds));
        const automatic = Array.from(pairs, ([id, pair]): PreviewMessageGroup => ({
            id, kind: 'discovery', title: 'NF Discovery', memberIds: [id, pair.responseId], summary: pair.service || pair.targetNf,
        })).filter(group => !group.memberIds.some(id => authoredMembers.has(id)));
        return resolvePreviewMessageGroups(timelineSignals, [...authored, ...automatic], perspectiveProjection.visibleStepIds, decisionStepId);
    }, [sourceSteps, timelineSignals, compactRecordedDetails, draftPreview, perspectiveProjection, decisionStepId]);
    const entryGroup = readingEntry?.groupId && readingEntry.stepId ? messageGroups.byFirst.get(readingEntry.stepId) : undefined;
    const walkthroughGroup = entryGroup?.id === readingEntry?.groupId ? entryGroup : undefined;
    const timelineSteps = useMemo(() => {
        if (!foldedMessageGroups.length) return visibleSignals;
        const hidden = new Set([...messageGroups.byFirst.values()].flatMap(group =>
            foldedMessageGroups.includes(group.id) ? group.memberIds.slice(1) : []));
        return visibleSignals.filter(step => !hidden.has(step.id));
    }, [visibleSignals, messageGroups, foldedMessageGroups]);
    const navigableSteps = useMemo(() => [...preconditions, ...visibleSignals], [preconditions, visibleSignals]);
    const nasPaths = useMemo(() => indexNasForwarding(steps), [steps]);
    const presentations = useMemo(() => new Map(steps.filter((step): step is MessageStep => step.type === 'message')
        .map(step => [step.id, messagePresentation(step, nasPaths.get(step.id)?.messageName)])), [steps, nasPaths]);

    // Calculate active nodes dynamically
    const activeNodes = useMemo(() => {
        const nodes = new Set<string>();
        declaredNodes?.forEach(node => nodes.add(node));
        const edges: NodeEdge[] = [];
        const payloadEdges: NodeEdge[] = [];
        messageSteps.forEach(step => {
            if (step.type !== 'message') return;
            if (useInstanceLanes) {
                const [source, target] = previewMessageEndpoints(step, true);
                nodes.add(source);
                nodes.add(target);
                const layoutEdges = captureLayoutEdges(step, allMessageSteps, [source, target], useInstanceLanes);
                (isUserPlaneLayoutStep(step) ? payloadEdges : edges).push(...layoutEdges);
                return;
            }
            const { source, target } = getStepNodes(step as MessageStep);
            nodes.add(source);
            nodes.add(target);
            const layoutEdges = captureLayoutEdges(step, allMessageSteps, [source, target], useInstanceLanes);
            (isUserPlaneLayoutStep(step) ? payloadEdges : edges).push(...layoutEdges);
        });

        viewSteps.forEach(step => {
            if (step.type === 'generic' && step.operation?.target) nodes.add(step.operation.target);
            if (step.type === 'generic') step.operation?.participants?.forEach(participant => nodes.add(participant));
            if (step.type === 'generic' && step.operation?.payloadFlow) {
                const path = step.operation.payloadFlow.path;
                path.forEach(node => nodes.add(node));
                for (let index = 0; index < path.length - 1; index++) {
                    payloadEdges.push([path[index], path[index + 1]]);
                }
            }
        });
        // Keep the complete source inventory available to the shared reader.
        // A compact projection may fold a UE NAS child into its NGAP carrier,
        // but that must never remove the UE lane from the diagram.
        if (!useInstanceLanes) {
            (nodeLabelSteps ?? []).forEach(step => {
                if (step.type !== 'message') return;
                [step.source, step.target].filter((endpoint): endpoint is string => !!endpoint
                    && parseNodeLabel(endpoint).baseRole.toUpperCase() === 'UE')
                    .forEach(endpoint => nodes.add(endpoint));
            });
        }
        if (timelineSteps.some(step => step.type === 'generic' && !step.annotation && !step.operation?.target
            && !step.operation?.publicActionId)) nodes.add('Flow');
        if (nodes.size === 0 && timelineSteps.some(step => step.type !== 'generic' || !step.annotation)) nodes.add('Flow');

        const ordered = orderNodesForSwimlane(Array.from(nodes), edges, {
            anchorBaseRoles: ['UE'],
            secondaryEdges: payloadEdges,
        });
        const rank = (node: string) => {
            const index = preferredLaneOrder?.findIndex(role => role.toLowerCase() === node.toLowerCase()) ?? -1;
            return index < 0 ? preferredLaneOrder?.length ?? 0 : index;
        };
        const proposed = preferredLaneOrder && payloadEdges.length === 0
            ? ordered.sort((left, right) => rank(left) - rank(right))
            : ordered;
        const previous = laneOrder.current;
        const stable = previous?.source === sourceSteps ? retainLaneOrder(previous.order, proposed) : proposed;
        laneOrder.current = { source: sourceSteps, order: stable };
        return stable;
    }, [messageSteps, allMessageSteps, viewSteps, timelineSteps, useInstanceLanes, preferredLaneOrder, sourceSteps, nodeLabelSteps, declaredNodes]);

    const inlineBranchRef = useRef<HTMLDivElement>(null);
    const [inlineBranchHeight, setInlineBranchHeight] = useState(40);
    const decisionIndex = timelineSteps.findIndex(step => step.id === decisionStepId);
    const showInlineBranches = decisionIndex >= 0;
    useLayoutEffect(() => {
        const element = inlineBranchRef.current;
        if (!showInlineBranches || !element) return;
        const measure = () => {
            if (element.offsetHeight > 0) setInlineBranchHeight(element.offsetHeight);
        };
        measure();
        if (typeof ResizeObserver === 'undefined') return;
        const observer = new ResizeObserver(measure);
        observer.observe(element);
        return () => observer.disconnect();
    }, [showInlineBranches]);

    const messageNoteKeys = useMemo(() => showDescriptions ? inlineMessageNoteKeys(sourceSteps) : new Map<string, string>(),
        [sourceSteps, showDescriptions]);
    const descriptionLeadNotes = useMemo(() => {
        const notes = new Map<string, string[]>();
        if (!showDescriptions || previewWidth <= 800 || draftPreview) return notes;
        const preceding = new Map(timelineSteps.map((step, index) => [step.id, timelineSteps[index - 1]?.id]));
        for (const { annotation } of flowNotes(sourceSteps)) {
            const placement = annotation.placement;
            if (placement?.kind !== 'node' || !placement.beforeStepId || !placement.participantId) continue;
            if (placement.afterStepId && preceding.get(placement.beforeStepId) !== placement.afterStepId) continue;
            const owners = notes.get(placement.beforeStepId) ?? [];
            owners.push(placement.participantId);
            notes.set(placement.beforeStepId, owners);
        }
        return notes;
    }, [sourceSteps, timelineSteps, showDescriptions, previewWidth, draftPreview]);
    const layoutInput = useMemo<PreviewLayoutInput[]>(() => timelineSteps.map(step => {
        if (step.type === 'generic') {
            const payload = step.operation?.payloadFlow;
            const title = step.title.trim();
            const specificTitle = title && !/^(?:Action|Payload)$/i.test(title) ? title : undefined;
            const flowLabel = payload ? specificTitle
                ? `${specificTitle}${/\b(?:UL|DL)\b/i.test(specificTitle) ? '' : ` · ${payload.direction}`}`
                    + `${/\b[\d,]+ packets?\b/i.test(specificTitle) ? '' : ` · ${payload.packetCount} packets`}`
                : `${payload.direction} payload · ${payload.packetCount} packets` : '';
            const target = step.operation?.target || 'Flow';
            return { id: step.id, kind: payload ? 'payload' : 'operation', source: payload?.path[0] ?? target,
                target: payload?.path[payload.path.length - 1] ?? target, title: payload ? flowLabel : step.title,
                annotation: payload ? undefined : `${operationLabel(step)}${step.operation?.kind === 'wait' && step.operation.wait?.mode === 'duration' && step.operation.wait.durationSeconds != null ? ` · ${step.operation.wait.durationSeconds} s` : ''}`,
                route: payload?.path };
        }
        const [source, target] = previewMessageEndpoints(step, useInstanceLanes);
        const presentation = presentations.get(step.id) ?? messagePresentation(step);
        const http = presentation.http;
        const httpLabel = http ? `${http.kind === 'request' ? 'Request' : http.kind === 'response' ? 'Response' : 'Headers not fully decoded'}${http.kind === 'request' && http.method ? ` · ${http.method}` : http.kind === 'response' && http.status ? ` · ${http.status}` : ''} · ${displayNode(source)} → ${displayNode(target)}` : undefined;
        const encapsulation = step.capture?.encapsulation?.split('\n')[0] || '';
        const carrierLabel = /^(?:Same-frame carrier:|RRC carrier:|同帧承载：|RRC 承载：)/.test(encapsulation)
            ? encapsulation.replace(/^同帧承载：/, 'Same-frame carrier: ').replace(/^RRC 承载：/, 'RRC carrier: ') : undefined;
        const group = messageGroups.byFirst.get(step.id);
        const owningNotes = descriptionLeadNotes.get(step.id)?.filter(owner => owner === source).length ?? 0;
        const hasLeadNote = group?.kind === 'discovery' && owningNotes > 0
            || presentation.diagramName === 'Nnrf_NFDiscovery Request' && owningNotes > 1;
        const descriptionLeadHeight = hasLeadNote ? Math.max(100, Math.round(104 * zoom)) : undefined;
        if (group && foldedMessageGroups.includes(group.id)) {
            return { id: step.id, kind: 'message-group', source, target, title: '', groupedStepIds: group.memberIds.slice(1), descriptionLeadHeight };
        }
        const noteSources = messageNoteKeys.size ? sourceStepIdsForProjectedStep(step, sourceSteps) : [];
        return { id: step.id, kind: 'message', source, target, title: presentation.diagramName,
            messageNoteKey: noteSources.length === 1 && activeNodes.includes(source) && activeNodes.includes(target) ? messageNoteKeys.get(noteSources[0]) : undefined,
            beforeHeight: group ? MESSAGE_GROUP_HEIGHT : undefined,
            descriptionLeadHeight,
            afterHeight: step.id === decisionStepId ? inlineBranchHeight : undefined,
            annotation: httpLabel || presentation.nas?.caption || carrierLabel,
            annotationKind: httpLabel ? 'http' : presentation.nas ? 'nas' : 'carrier' };
    }), [timelineSteps, presentations, useInstanceLanes, nodeLabels, decisionStepId, inlineBranchHeight, messageGroups, foldedMessageGroups, sourceSteps, messageNoteKeys, activeNodes, descriptionLeadNotes, zoom]);
    const descriptionSpacingPresenter = useMemo(() => createDescriptionPresenter(), []);
    const descriptionSpacing = useMemo(() => {
        const makeLayout = (input: PreviewLayoutInput[]) => createPreviewLayout(
            activeNodes.map(id => ({ id, label: displayNode(id) })), input, diagramViewport.width, zoom,
            compactLanes, textMetrics.measure, textMetrics.family, String(allTimelineSteps.length).length);
        const base = makeLayout(layoutInput);
        const eligible = new Map<string, number>();
        const gaps = new Set<number>();
        const plan: {
            base: typeof base;
            makeLayout: typeof makeLayout;
            eligible: typeof eligible;
            gaps: typeof gaps;
            fit?: DescriptionPresentation;
        } = { base, makeLayout, eligible, gaps };
        if (!showDescriptions || previewWidth <= 800 || draftPreview) return plan;

        const rowIndex = new Map(layoutInput.map((row, index) => [row.id, index]));
        for (const note of flowNotes(sourceSteps)) {
            const placement = note.annotation.placement;
            if (placement?.kind !== 'node' || !placement.beforeStepId || !placement.afterStepId) continue;
            const index = rowIndex.get(placement.beforeStepId);
            if (index === undefined || index === 0) continue;
            const reply = layoutInput[index], request = layoutInput[index - 1];
            if (request.id === placement.afterStepId && request.kind === 'message' && reply.kind === 'message'
                && request.target === placement.participantId && request.target === reply.source
                && request.source === reply.target && request.source !== request.target
                && !reply.descriptionLeadHeight && !reply.beforeHeight) {
                eligible.set(note.id, index);
            }
        }
        if (!eligible.size) return plan;

        // Only a missing callout can add space, so layouts with room keep the
        // regular message rhythm. The authored interval and lane stay intact.
        const fit = descriptionSpacingPresenter(sourceSteps, viewSteps, base, base.headerHeight + TOP_PADDING,
            textMetrics.measure, textMetrics.family, activeNodes, zoom);
        for (const id of fit.spaceOmittedIds) {
            const index = eligible.get(id);
            if (index !== undefined) gaps.add(index);
        }
        return { ...plan, fit };
    }, [activeNodes, nodeLabels, layoutInput, diagramViewport.width, zoom, compactLanes, textMetrics, allTimelineSteps.length,
        showDescriptions, previewWidth, draftPreview, sourceSteps, viewSteps, descriptionSpacingPresenter]);
    const [measuredDescriptionGaps, setMeasuredDescriptionGaps] = useState<{
        plan: typeof descriptionSpacing;
        rows: number[];
    }>();
    const diagramLayout = useMemo(() => {
        const { base, makeLayout, gaps } = descriptionSpacing;
        const measured = measuredDescriptionGaps?.plan === descriptionSpacing ? measuredDescriptionGaps.rows : [];
        if (!gaps.size && !measured.length) return base;
        return makeLayout(layoutInput.map((row, index) => gaps.has(index) || measured.includes(index)
            ? { ...row, descriptionLeadHeight: Math.round(72 * zoom) } : row));
    }, [descriptionSpacing, measuredDescriptionGaps, layoutInput, zoom]);
    const laneCenter = (index: number) => diagramLayout.centers[index] ?? diagramLayout.canvasWidth / 2;
    const laneWidth = (index: number) => diagramLayout.headerWidths[index] ?? 60 * zoom;
    const COL_WIDTH = Math.min(...diagramLayout.gaps, 200 * zoom);
    const CANVAS_WIDTH = diagramLayout.canvasWidth;
    const branchRow = showInlineBranches ? diagramLayout.rows[decisionIndex] : undefined;
    const branchWidth = Math.max(0, Math.min(240, (diagramViewport.width || 320) - 16));
    const branchLeft = branchRow
        ? Math.max(8, Math.min((branchRow.source + branchRow.target - branchWidth) / 2, CANVAS_WIDTH - branchWidth - 8))
        : 8;
    const HEADER_HEIGHT = diagramLayout.headerHeight;
    const descriptionPresenter=useMemo(()=>createDescriptionPresenter(),[]);
    const descriptionHostRef=useRef<HTMLDivElement>(null),descriptionCanvasRef=useRef<HTMLDivElement>(null);
    const [measuredDescriptionScene,setMeasuredDescriptionScene]=useState<{layout:typeof diagramLayout;scene:Page31Scene}>();
    const descriptionPresentation = useMemo(() => {
        const measured = measuredDescriptionScene?.layout === diagramLayout ? measuredDescriptionScene.scene : undefined;
        if (!measured && descriptionSpacing.base === diagramLayout && descriptionSpacing.fit) return descriptionSpacing.fit;
        return descriptionPresenter(sourceSteps, viewSteps, diagramLayout,
            HEADER_HEIGHT + TOP_PADDING, textMetrics.measure, textMetrics.family, activeNodes, zoom, measured);
    }, [sourceSteps, viewSteps, diagramLayout, HEADER_HEIGHT, TOP_PADDING, textMetrics, activeNodes, zoom,
        descriptionPresenter, measuredDescriptionScene, descriptionSpacing]);
    useLayoutEffect(() => {
        if (measuredDescriptionScene?.layout !== diagramLayout || !descriptionSpacing.eligible.size) return;
        const existing = measuredDescriptionGaps?.plan === descriptionSpacing ? measuredDescriptionGaps.rows : [];
        const added = new Set<number>();
        for (const id of descriptionPresentation.spaceOmittedIds) {
            const index = descriptionSpacing.eligible.get(id);
            if (index !== undefined && !descriptionSpacing.gaps.has(index) && !existing.includes(index)) added.add(index);
        }
        // Retain measured corrections for this layout input so placing a note
        // in the newly available space cannot remove that space again.
        if (added.size) setMeasuredDescriptionGaps({ plan: descriptionSpacing, rows: [...existing, ...added] });
    }, [diagramLayout, descriptionPresentation, descriptionSpacing, measuredDescriptionGaps, measuredDescriptionScene]);
    const messageNoteEntries = useMemo(() => new Map(descriptionPresentation.entries.flatMap(entry =>
        entry.messageRowId ? [[entry.messageRowId, entry] as const] : [])), [descriptionPresentation]);
    const activeDescriptionStatus = descriptionPreviewStatus(activeDescriptionId, sourceSteps, viewSteps, descriptionPresentation, showDescriptions);
    const readingDescriptionId = draftPreview ? activeDescriptionId : activeNoteId;
    const focusedNote = sourceSteps.find(step => step.id === focusedNoteId && isFlowNote(step));
    const contextualNote = !descriptionChoice && isFlowNote(focusedNote) ? focusedNote : undefined;
    const choiceNotes = descriptionChoice ? flowNotes(sourceSteps).filter(note => descriptionBindingKey(note) === descriptionChoice.bindingKey) : [];
    useEffect(() => {
        if (!draftPreview || !diagramViewport.width) return;
        onDescriptionPreviewFeedback?.({ steps: sourceSteps, noteId: activeDescriptionId, status: activeDescriptionStatus });
    }, [draftPreview, diagramViewport.width, sourceSteps, activeDescriptionId, activeDescriptionStatus, onDescriptionPreviewFeedback]);
    const returningToDescription = Boolean(descriptionReturn.current && !notesOpen);

    // Layout coordinates also reach rows outside the mounted virtual window.
    // Consume this request once so manual scrolling remains under reader control.
    const previousNavigableSteps = useRef(navigableSteps);
    const selectedIdForScenario = previousRecordedScenarioId.current !== recordedScenarioId ? initialSelectedStepId : selectedStepId;
    const resolvedSelectedStepId =
        selectedIdForScenario && navigableSteps.some((s) => s.id === selectedIdForScenario)
            ? selectedIdForScenario
            : selectedIdForScenario && previousRecordedScenarioId.current === recordedScenarioId ? retainStepSelection(previousNavigableSteps.current, navigableSteps, selectedIdForScenario)
            : draftPreview && controlledSelectedStepId === null ? null : timelineSteps.find(step => step.type !== 'generic' || !step.annotation)?.id ?? preconditions[0]?.id ?? null;

    useLayoutEffect(() => {
        previousNavigableSteps.current = navigableSteps;
        if (selectedStepId !== resolvedSelectedStepId) setSelectedStepId(resolvedSelectedStepId);
    }, [selectedStepId, resolvedSelectedStepId, navigableSteps]);

    const selectedStep = useMemo(
        () => steps.find((s) => s.id === resolvedSelectedStepId),
        [steps, resolvedSelectedStepId],
    );
    const selectedMessageIndex = navigableSteps.findIndex(step => step.id === resolvedSelectedStepId);
    const previousGeometry = useRef<{ layout: typeof diagramLayout; top: number; source: TestStep[]; revision: string }>();
    useLayoutEffect(() => {
        const previous = previousGeometry.current;
        const viewport = containerRef.current;
        const top = HEADER_HEIGHT + TOP_PADDING;
        // Restoring a captured view may also restore its zoom. Let that
        // restore settle before applying geometry continuity compensation.
        if (readingViewScroll.current) {
            previousGeometry.current = { layout: diagramLayout, top, source: sourceSteps, revision: scenarioRevision };
            return;
        }
        if (previous && viewport && previous.source === sourceSteps && previous.revision === scenarioRevision
            && previous.layout !== diagramLayout) {
            const selected = previous.layout.rows.findIndex(row => row.id === resolvedSelectedStepId);
            const selectedTop = selected < 0 ? -Infinity : previous.top + previous.layout.offsets[selected];
            const index = selectedTop >= viewport.scrollTop + HEADER_HEIGHT && selectedTop < viewport.scrollTop + viewport.clientHeight
                ? selected : previewRowAt(previous.layout.offsets, viewport.scrollTop + HEADER_HEIGHT - previous.top);
            const anchorId = previous.layout.rows[index]?.id;
            const next = diagramLayout.rows.findIndex(row => row.id === anchorId);
            if (next >= 0) viewport.scrollTop += top + diagramLayout.offsets[next] - previous.top - previous.layout.offsets[index];
            setDiagramViewport(current => ({ ...current, top: Math.floor(viewport.scrollTop / 128) * 128 }));
        }
        previousGeometry.current = { layout: diagramLayout, top, source: sourceSteps, revision: scenarioRevision };
    }, [diagramLayout, HEADER_HEIGHT, TOP_PADDING, sourceSteps, scenarioRevision]);
    const presentationFor = (step: MessageStep): MessagePresentation => presentations.get(step.id) ?? messagePresentation(step);
    const selectedNasPath = resolvedSelectedStepId ? nasPaths.get(resolvedSelectedStepId) : undefined;
    // Compact visible rows while keeping their original end-to-end step numbers.
    // Keep the selected row mounted so navigation can reveal a distant message.
    const visibleTimeline = useMemo(() => {
        if (timelineSteps.length <= 200) return timelineSteps.map((step, index) => ({ step, index }));
        const start = Math.max(0, previewRowAt(diagramLayout.offsets, diagramViewport.top - HEADER_HEIGHT - TOP_PADDING) - 8);
        const end = Math.min(timelineSteps.length, previewRowAt(diagramLayout.offsets, diagramViewport.top + diagramViewport.height - HEADER_HEIGHT - TOP_PADDING) + 9);
        const indices = new Set(Array.from({ length: Math.max(0, end - start) }, (_, offset) => start + offset));
        const group = resolvedSelectedStepId ? messageGroups.byMember.get(resolvedSelectedStepId) : undefined;
        const selected = timelineSteps.findIndex(step => step.id === (group && foldedMessageGroups.includes(group.id) ? group.memberIds[0] : resolvedSelectedStepId));
        if (selected >= 0) indices.add(selected);
        return [...indices].sort((a, b) => a - b).map(index => ({ step: timelineSteps[index], index }));
    }, [timelineSteps, diagramViewport, HEADER_HEIGHT, TOP_PADDING, diagramLayout, resolvedSelectedStepId, messageGroups, foldedMessageGroups]);
    useLayoutEffect(()=>{
        const canvas=descriptionCanvasRef.current,fallback=descriptionPresentation.scene;
        if(!showDescriptions||!canvas||!fallback||!flowNotes(sourceSteps).length)return;
        // Match the original study: measure after the committed frame. Reading
        // live geometry inside a React state updater feeds transitional Build
        // layout back into a synchronous render loop. Hidden retained modes
        // keep their last scene, and use the same subpixel normalization as the
        // shared planner when they become visible again.
        const frame=requestAnimationFrame(()=>{
            if(!canvas.clientWidth||!canvas.getBoundingClientRect().height)return;
            const base=measuredDescriptionScene?.layout===diagramLayout?measuredDescriptionScene.scene:fallback;
            const measured=readDescriptionScene(canvas,base);
            if(measured===base)return;
            const scene=stableMeasuredScene(measured),identity=JSON.stringify(scene);
            setMeasuredDescriptionScene(previous=>previous?.layout===diagramLayout&&JSON.stringify(previous.scene)===identity?previous:{layout:diagramLayout,scene});
        });
        return()=>cancelAnimationFrame(frame);
    },[diagramLayout,visibleTimeline,textMetrics,activeNodes,zoom,showDescriptions]);
    const selectedHttpInfo = selectedStep?.type === 'message' ? presentationFor(selectedStep).http : null;
    const selectedMessageEndpoints = selectedStep?.type === 'message'
        ? selectedStep.protocol === 'NAS-EPS'
            ? previewMessageEndpoints(selectedStep, useInstanceLanes)
            : [selectedStep.source, selectedStep.target] as [string | undefined, string | undefined]
        : undefined;
    const changeMobilePane = useCallback((pane: 'flow' | 'detail', moveFocus = true) => {
        if (pane === mobilePane) return;
        paneFocusRequest.current = moveFocus ? pane : null;
        setMobilePane(pane);
    }, [mobilePane]);
    const matchingCheckpoints = recordedComparison?.checkpoints.filter(point =>
        recordedScenarioId && point.readings[recordedScenarioId].stepId === resolvedSelectedStepId);
    const recordedCheckpoint = matchingCheckpoints?.find(point => point.label === recordedLocateRequest?.checkpointLabel)
        ?? matchingCheckpoints?.[0];
    const comparisonShortcut = recordedScenario?.onInspect ? recordedCheckpoint : undefined;
    const openCheckpoint = recordedComparison?.checkpoints.find(point => point.label === comparisonLabel);
    const movedToBranchPoint = recordedLocateRequest?.usedFallback && recordedLocateRequest.stepId === resolvedSelectedStepId;
    const checkpointNotes = showDescriptions && recordedCheckpoint ? flowNotes(sourceSteps).filter(note => {
        if (!(previewWidth > 0 && previewWidth <= 800) && !descriptionPresentation.spaceOmittedIds.includes(note.id)) return false;
        const scope = resolveDescription(note, sourceSteps, viewSteps);
        return scope.status !== 'invalid' && !!resolvedSelectedStepId
            && [...scope.renderedTargetIds, ...scope.renderedBoundaryIds].includes(resolvedSelectedStepId);
    }) : [];
    const branchNotes = useMemo(() => {
        if (!showDescriptions || !recordedScenarioId || !recordedComparison || !decisionPoint) return [];
        const points = recordedComparison.checkpoints;
        const related = new Set(points.slice(Math.max(0, points.indexOf(decisionPoint) - 1), points.indexOf(decisionPoint) + 1)
            .map(point => point.readings[recordedScenarioId].stepId));
        return flowNotes(sourceSteps).filter(note => {
            if (note.annotation.placement?.kind !== 'node') return false;
            const scope = resolveDescription(note, sourceSteps, viewSteps);
            if (scope.status !== 'resolved') return false;
            return [...scope.renderedBoundaryIds, ...projectNoteStepIds(note.annotation.evidenceStepIds ?? [], sourceSteps, viewSteps)]
                .some(id => related.has(id));
        });
    }, [showDescriptions, recordedScenarioId, recordedComparison, decisionPoint, sourceSteps, viewSteps]);
    const chooseRecordedBranch = (id: string) => {
        if (!recordedScenario || id === recordedScenarioId) return;
        if (recordedScenarioId && recordedCheckpoint && recordedComparison && recordedScenario.scene) {
            const relatedSteps = new Map(recordedComparison.checkpoints.map(point =>
                [point.readings[recordedScenarioId].stepId, point.readings[id].stepId]));
            transition.prepare(resolvedSelectedStepId, relatedSteps);
        }
        recordedScenario.onChange(id, resolvedSelectedStepId ?? undefined);
    };
    const revealMessageGroup = useCallback((stepId: string) => {
        const group = messageGroups.byMember.get(stepId);
        if (group) setFoldedMessageGroups(current => current.includes(group.id) ? current.filter(id => id !== group.id) : current);
    }, [messageGroups]);
    const toggleMessageGroup = (groupId: string) => {
        transition.prepare(`group:${groupId}`);
        setFoldedMessageGroups(current => current.includes(groupId) ? current.filter(id => id !== groupId) : [...current, groupId]);
    };
    const openComparison = (trigger: HTMLButtonElement | 'shortcut', point: NonNullable<typeof recordedCheckpoint>) => {
        comparisonReturn.current ??= {
            trigger, pane: mobilePane, detailsVisible: requestedDetailsVisible,
            scrollTop: containerRef.current?.scrollTop ?? 0,
            scrollLeft: containerRef.current?.scrollLeft ?? 0,
            pdf: pdfPanel, pdfExpanded,
        };
        suppressSelectionReveal.current = true;
        setPdfExpanded(false);
        setPdfPanel(panel => panel.isOpen ? { ...panel, isOpen: false } : panel);
        comparisonFocus.current = 'comparison';
        setComparisonLabel(point.label);
        setDetailsVisible(true);
        changeMobilePane('detail');
    };
    const closeComparison = () => {
        const previous = comparisonReturn.current;
        comparisonReturn.current = null;
        setComparisonLabel(undefined);
        if (!previous) return;
        comparisonFocus.current = previous.trigger;
        comparisonScroll.current = previous;
        setDetailsVisible(previous.detailsVisible);
        changeMobilePane(previous.pane);
        setPdfPanel(previous.pdf);
        setPdfExpanded(previous.pdfExpanded);
    };
    const rememberDescription = useCallback(() => {
        if (!activeNoteId || !sourceSteps.some(step => step.id === activeNoteId && isFlowNote(step))) return;
        const previous = notesReturn.current ?? { detailsVisible: requestedDetailsVisible, mobilePane };
        descriptionReturn.current = {
            noteId: activeNoteId,
            detailsVisible: previous.detailsVisible,
            mobilePane: previous.mobilePane,
            scrollTop: containerRef.current?.scrollTop ?? 0,
            scrollLeft: containerRef.current?.scrollLeft ?? 0,
            noteScrollTop: notesScrollRef.current?.scrollTop ?? 0,
            allOpen: notesAllOpen,
            focusedNoteId,
        };
    }, [activeNoteId, sourceSteps, requestedDetailsVisible, mobilePane, notesAllOpen, focusedNoteId]);
    const selectStep = useCallback((id: string, preserveDescriptionSelection = false) => {
        setFieldReveal(undefined);
        revealMessageGroup(id);
        comparisonReturn.current = null;
        setComparisonLabel(undefined);
        pendingDescriptionLocate.current = undefined;
        suppressSelectionReveal.current = false;
        const leaveNotes = !dockedNotes || preserveDescriptionSelection;
        if (notesOpen && leaveNotes) {
            rememberDescription();
            if (preserveDescriptionSelection && descriptionReturn.current) {
                descriptionReturn.current.referenceOrigin = { selectedId: resolvedSelectedStepId, explicitId: explicitlySelectedStepId };
            }
            notesReturn.current = null;
            setNotesAllOpen(false);
            setNotesOpen(false);
        }
        if (id !== resolvedSelectedStepId) {
            setPdfExpanded(false);
            setPdfPanel(panel => panel.isOpen ? { ...panel, isOpen: false } : panel);
        }
        setSelectedStepId(id);
        setExplicitlySelectedStepId(id);
        onSelectStep?.(id);
        onResumeMessageReading?.();
        const selectedSource = steps.find(step => step.id === id);
        const sourceIds = selectedSource ? sourceStepIdsForProjectedStep(selectedSource, sourceSteps) : [];
        onSelectSourceStep?.(sourceIds[0] ?? id);
        if (!draftPreview) {
            changeMobilePane('detail');
            setDetailsVisible(true);
        } else changeMobilePane('flow');
        if (activeNoteId && leaveNotes) setActiveNoteId(undefined);
    }, [notesOpen, dockedNotes, setNotesOpen, resolvedSelectedStepId, explicitlySelectedStepId, onSelectStep, onResumeMessageReading, onSelectSourceStep, changeMobilePane, activeNoteId, sourceSteps, steps, draftPreview, rememberDescription, revealMessageGroup]);
    const locateRecordedStep = useCallback((stepId: string) => {
        if (!viewSteps.some(step => step.id === stepId)) setPerspectiveIds([]);
        selectStep(stepId);
    }, [viewSteps, selectStep]);
    const lastRecordedLocate = useRef<typeof recordedLocateRequest>();
    useEffect(() => {
        if (!recordedLocateRequest || lastRecordedLocate.current === recordedLocateRequest
            || !steps.some(step => step.id === recordedLocateRequest.stepId)) return;
        lastRecordedLocate.current = recordedLocateRequest;
        if (recordedLocateRequest.intent === 'inspect') {
            if (comparisonReturn.current) comparisonFocus.current = 'message';
            locateRecordedStep(recordedLocateRequest.stepId);
        } else {
            suppressSelectionReveal.current = false;
            if (recordedLocateRequest.intent === 'scene') {
                comparisonReturn.current = null;
                setComparisonLabel(undefined);
                changeMobilePane('flow');
            }
            if (!viewSteps.some(step => step.id === recordedLocateRequest.stepId)) setPerspectiveIds([]);
            revealMessageGroup(recordedLocateRequest.stepId);
            setSelectedStepId(recordedLocateRequest.stepId);
        }
    }, [recordedLocateRequest, steps, viewSteps, locateRecordedStep, changeMobilePane, revealMessageGroup]);
    const selectAdjacent = useCallback((offset: number) => {
        const next = navigableSteps[selectedMessageIndex + offset];
        if (next) selectStep(next.id);
    }, [navigableSteps, selectedMessageIndex, selectStep]);
    useEffect(() => {
        if (!notesOpen) return;
        comparisonReturn.current = null;
        setComparisonLabel(undefined);
        suppressSelectionReveal.current = true;
        notesReturn.current ??= { detailsVisible: requestedDetailsVisible, mobilePane, scrollTop: containerRef.current?.scrollTop };
        if (!dockedNotes) {
            setDetailsVisible(true);
            if (mobilePane !== 'detail') changeMobilePane('detail');
        }
        requestAnimationFrame(() => notesHeadingRef.current?.focus({ preventScroll: true }));
    }, [notesOpen, dockedNotes, descriptionChoice?.bindingKey, focusedNoteId]);
    const closeDescription = useCallback(() => {
        setDescriptionChoice(undefined);
        pendingDescriptionLocate.current = undefined;
        descriptionReturn.current = null;
        setFocusedNoteId(undefined);
        const previous = notesReturn.current;
        notesReturn.current = null;
        setNotesAllOpen(false);
        setNotesOpen(false);
        if (!dockedNotes) {
            setDetailsVisible(previous?.detailsVisible ?? false);
            changeMobilePane(previous?.mobilePane ?? 'flow');
        }
        requestAnimationFrame(() => {
            if (!dockedNotes && previous?.scrollTop !== undefined) containerRef.current?.scrollTo?.({ top: previous.scrollTop, behavior: 'auto' });
            const entry = descriptionTrigger.current;
            if (entry?.isConnected && (entry === readingEntry?.returnFocusTo || entry.dataset.fieldNotePath)) {
                entry.focus({ preventScroll: true });
                return;
            }
            if (entry?.dataset.fieldNotePath) {
                const replacement = Array.from(rootRef.current?.querySelectorAll<HTMLButtonElement>('[data-field-note-path]') ?? [])
                    .find(button => button.dataset.fieldNotePath === entry.dataset.fieldNotePath);
                if (replacement) { replacement.focus(); return; }
            }
            if (entry?.dataset.resultNote) {
                const replacement = Array.from(rootRef.current?.querySelectorAll<HTMLButtonElement>('[data-result-note]') ?? [])
                    .find(button => button.dataset.resultNote === entry.dataset.resultNote);
                if (replacement) { replacement.focus({ preventScroll: true }); return; }
            }
            const inspectorNote = entry?.dataset.stepDescription;
            const inspectorStep = entry?.closest<HTMLElement>('[data-step-descriptions]')?.dataset.stepDescriptions;
            if (inspectorNote && inspectorStep) {
                const button = Array.from(rootRef.current?.querySelectorAll<HTMLButtonElement>('[data-step-description]') ?? [])
                    .find(button => button.dataset.stepDescription === inspectorNote && button.closest<HTMLElement>('[data-step-descriptions]')?.dataset.stepDescriptions === inspectorStep);
                const disclosure = button?.closest('details');
                if (button) {
                    if (disclosure) disclosure.open = true;
                    button.focus();
                    return;
                }
            }
            const viewport = containerRef.current?.getBoundingClientRect();
            const header = descriptionCanvasRef.current?.querySelector('[data-preview-lane]')?.parentElement?.getBoundingClientRect();
            const visible = (button: HTMLButtonElement) => {
                if (!button.isConnected || !viewport) return false;
                const rect = button.getBoundingClientRect();
                return rect.height > 0 && rect.width > 0 && rect.top >= Math.max(viewport.top, header?.bottom ?? viewport.top)
                    && rect.bottom <= viewport.bottom && rect.left < viewport.right && rect.right > viewport.left;
            };
            const replacement = Array.from(descriptionHostRef.current?.querySelectorAll<HTMLButtonElement>('[data-description-entry]') ?? [])
                .find(button => button.dataset.descriptionIds === entry?.dataset.descriptionIds && visible(button));
            (entry && visible(entry) ? entry : replacement ?? (notesTriggerRef ?? localNotesTriggerRef).current)?.focus({ preventScroll: true });
        });
    }, [setNotesOpen, changeMobilePane, notesTriggerRef, dockedNotes, readingEntry]);
    const restoreDescription = useCallback(() => {
        pendingDescriptionLocate.current = undefined;
        const previous = descriptionReturn.current;
        if (!previous) return false;
        setFieldReveal(undefined);
        descriptionReturn.current = null;
        if (!sourceSteps.some(step => step.id === previous.noteId && isFlowNote(step))) return false;
        if (previous.referenceOrigin) {
            suppressSelectionReveal.current = true;
            setSelectedStepId(previous.referenceOrigin.selectedId);
            setExplicitlySelectedStepId(previous.referenceOrigin.explicitId);
        }
        notesReturn.current = {
            detailsVisible: previous.detailsVisible,
            mobilePane: previous.mobilePane,
            scrollTop: previous.scrollTop,
        };
        if (!previous.focusedNoteId) setPreferredNoteId(previous.noteId);
        setFocusedNoteId(previous.focusedNoteId);
        pendingNoteScroll.current = { id: previous.noteId, top: previous.noteScrollTop };
        setActiveNoteId(previous.noteId);
        if (draftPreview) onSelectDescription?.(previous.noteId);
        setNotesAllOpen(previous.allOpen);
        setDetailsVisible(true);
        changeMobilePane('detail');
        setNotesOpen(true);
        requestAnimationFrame(() => {
            containerRef.current?.scrollTo?.({ top: previous.scrollTop, left: previous.scrollLeft, behavior: 'auto' });
        });
        return true;
    }, [changeMobilePane, setNotesOpen, draftPreview, onSelectDescription, sourceSteps]);

    const handleActiveNoteChange = useCallback((id: string | undefined) => {
        setActiveNoteId(id);
        if (id && !focusedNoteId) setPreferredNoteId(id);
        if (notesOpen) descriptionReturn.current = null;
    }, [notesOpen, focusedNoteId]);
    useLayoutEffect(() => {
        const scroll = notesScrollRef.current;
        const pending = pendingNoteScroll.current;
        if (!notesOpen || !scroll) return;
        scroll.scrollTop = pending && pending.id === activeNoteId ? pending.top : 0;
        pendingNoteScroll.current = undefined;
    }, [notesOpen, activeNoteId, descriptionChoice?.bindingKey]);
    const openDescription = (id: string, trigger: HTMLButtonElement) => {
        setDescriptionChoice(undefined);
        pendingDescriptionLocate.current = undefined;
        descriptionReturn.current = null;
        descriptionTrigger.current = trigger;
        descriptionPart.current = { id, key: trigger.dataset.descriptionPart ?? '' };
        suppressSelectionReveal.current = true;
        setFocusedNoteId(id);
        setActiveNoteId(id);
        if (draftPreview) onSelectDescription?.(id);
        setNotesOpen(true);
    };
    const openDescriptionGroup = (entry: DescriptionEntry, trigger: HTMLButtonElement) => {
        pendingDescriptionLocate.current = undefined;
        descriptionReturn.current = null;
        descriptionTrigger.current = trigger;
        suppressSelectionReveal.current = true;
        setFocusedNoteId(undefined);
        setActiveNoteId(undefined);
        setDescriptionChoice({ bindingKey: entry.bindingKey, partKey: entry.partKey });
        setNotesOpen(true);
    };
    const openNotesIndex = () => {
        setDescriptionChoice(undefined);
        setFocusedNoteId(undefined);
        descriptionTrigger.current = null;
        descriptionReturn.current = null;
        if (draftPreview && !activeDescriptionId) {
            const first = flowNotes(sourceSteps, notesOwnerId)[0];
            if (first) onSelectDescription?.(first.id);
        }
        setNotesOpen(true);
    };
    const locateDescription = (id: string) => {
        if (!descriptionPresentation.entries.some(item => item.ids.includes(id))) return;
        suppressSelectionReveal.current = true;
        pendingDescriptionLocate.current = id;
        if (previewWidth > 0 && previewWidth <= 800) {
            rememberDescription();
            notesReturn.current = null;
            setNotesOpen(false);
            changeMobilePane('flow');
        } else revealDescription(id);
    };
    const revealDescription = (id: string) => {
        pendingDescriptionLocate.current = undefined;
        const entry = descriptionPresentation.entries.find(item => item.ids.includes(id) && descriptionPart.current?.id === id && item.partKey === descriptionPart.current.key)
            ?? descriptionPresentation.entries.find(item => item.ids.includes(id));
        const viewport = containerRef.current;
        if (!entry || !viewport) return;
        const composition = descriptionPresentation.composition;
        const node = composition?.callouts.find(note => note.id === entry.renderId);
        const reference = composition?.references.find(note => note.id === entry.renderId);
        const gap = composition?.gaps.find(note => note.key === entry.baselineKey);
        const ownerId = node?.owner ?? gap?.participant;
        const owner = ownerId ? descriptionPresentation.scene?.geometry.lanes[ownerId] : undefined;
        const context = reference ? { start: reference.span.start - 12 * zoom, end: reference.span.end + 12 * zoom }
            : owner !== undefined ? { start: Math.min(owner, entry.x) - 12 * zoom, end: Math.max(owner, entry.x + entry.width) + 12 * zoom } : undefined;
        viewport.scrollTo({
            left: revealDescriptionAxis({ scroll: viewport.scrollLeft, size: viewport.clientWidth,
                maxScroll: Math.max(0, viewport.scrollWidth - viewport.clientWidth), target: { start: entry.x, end: entry.x + entry.width }, context }),
            top: revealDescriptionAxis({ scroll: viewport.scrollTop, size: viewport.clientHeight,
                maxScroll: Math.max(0, viewport.scrollHeight - viewport.clientHeight), leading: HEADER_HEIGHT,
                target: { start: entry.y, end: entry.y + entry.height }, whenOutside: 'center' }),
            behavior: 'auto',
        });
    };
    useLayoutEffect(() => {
        const id = pendingDescriptionLocate.current;
        if (!id || mobilePane !== 'flow') return;
        const frame = requestAnimationFrame(() => {
            if (pendingDescriptionLocate.current !== id) return;
            revealDescription(id);
            const entry = Array.from(descriptionHostRef.current?.querySelectorAll<HTMLButtonElement>('[data-description-entry]') ?? [])
                .filter(button => (JSON.parse(button.dataset.descriptionIds ?? '[]') as string[]).includes(id));
            const target = entry.find(button => descriptionPart.current?.id === id && button.dataset.descriptionPart === descriptionPart.current.key) ?? entry[0];
            target?.focus({ preventScroll: true });
        });
        return () => cancelAnimationFrame(frame);
    }, [mobilePane, detailsVisible, descriptionPresentation, diagramLayoutSize]);
    const readingViewScroll = useRef<{ top: number; left: number; detail: number; getFocus: () => HTMLElement | null }>();
    const [readingViewRevision, setReadingViewRevision] = useState(0);
    useImperativeHandle(readingViewRef, () => ({
        capture: () => {
            const savedScroll = { top: containerRef.current?.scrollTop ?? 0, left: containerRef.current?.scrollLeft ?? 0,
                detail: detailScrollRef.current?.scrollTop ?? 0 };
            const savedNotesReturn = notesReturn.current;
            const savedDescriptionTrigger = descriptionTrigger.current;
            const savedDescriptionPart = descriptionPart.current;
            const savedNoteScroll = notesScrollRef.current?.scrollTop;
            return {
                restore: getFocus => {
                    suppressSelectionReveal.current = true;
                    paneFocusRequest.current = null;
                    comparisonFocus.current = undefined;
                    comparisonReturn.current = null;
                    setComparisonLabel(undefined);
                    descriptionReturn.current = null;
                    pendingDescriptionLocate.current = undefined;
                    notesReturn.current = savedNotesReturn;
                    descriptionTrigger.current = savedDescriptionTrigger;
                    descriptionPart.current = savedDescriptionPart;
                    pendingNoteScroll.current = activeNoteId && savedNoteScroll !== undefined
                        ? { id: activeNoteId, top: savedNoteScroll } : undefined;
                    setSelectedStepId(resolvedSelectedStepId);
                    setExplicitlySelectedStepId(explicitlySelectedStepId);
                    setPerspectiveIds(perspectiveIds);
                    setFoldedMessageGroups(foldedMessageGroups);
                    setShowDescriptions(showDescriptions);
                    setLocalOptions(localOptions);
                    setZoom(zoom);
                    setNotesOpen(notesOpen);
                    setNotesAllOpen(notesAllOpen);
                    setPreferredNoteId(preferredNoteId);
                    setActiveNoteId(activeNoteId);
                    setFocusedNoteId(focusedNoteId);
                    setNotesSearch(notesSearch);
                    setDescriptionChoice(descriptionChoice);
                    setDetailsVisible(requestedDetailsVisible);
                    setMobilePane(requestedMobilePane);
                    setReadingExpanded(readingExpanded);
                    setFullDecode(fullDecode);
                    setFieldReveal(fieldReveal);
                    setPdfPanel(pdfPanel);
                    setPdfExpanded(pdfExpanded);
                    readingViewScroll.current = { ...savedScroll, getFocus };
                    setReadingViewRevision(value => value + 1);
                },
            };
        },
    }));
    const previousReadingEntry = useRef<typeof readingEntry>();
    useEffect(() => {
        if (!readingEntry || previousReadingEntry.current === readingEntry) return;
        previousReadingEntry.current = readingEntry;
        setDescriptionChoice(undefined);
        pendingDescriptionLocate.current = undefined;
        descriptionReturn.current = null;
        descriptionTrigger.current = null;
        descriptionPart.current = undefined;
        setFocusedNoteId(undefined);
        if (readingEntry.noteId && sourceSteps.some(step => isFlowNote(step) && step.id === readingEntry.noteId)) {
            suppressSelectionReveal.current = true;
            descriptionTrigger.current = readingEntry.returnFocusTo ?? null;
            setFocusedNoteId(readingEntry.noteId);
            setActiveNoteId(readingEntry.noteId);
            setNotesOpen(true);
            if (notesOpen && readingEntry.returnFocusTo) notesHeadingRef.current?.focus({ preventScroll: true });
        } else if (readingEntry.inspect && !readingEntry.groupId && readingEntry.stepId && steps.some(step => step.id === readingEntry.stepId)) {
            comparisonFocus.current = 'message';
            locateRecordedStep(readingEntry.stepId);
            if (readingEntry.fieldPath || readingEntry.fieldId) {
                setDetailsVisible(true);
                changeMobilePane('detail');
                setFieldReveal(readingEntry.fieldPath ? { stepId: readingEntry.stepId, path: readingEntry.fieldPath }
                    : { stepId: readingEntry.stepId, fieldId: readingEntry.fieldId! });
            }
        } else if (readingEntry.stepId && sourceSteps.some(step => !isFlowNote(step) && step.id === readingEntry.stepId)) {
            suppressSelectionReveal.current = false;
            if (readingEntry.revealFlow) {
                const anchor = readingEntry.groupId ? sourceSteps.find(step => step.id === readingEntry.stepId) : undefined;
                const requiredIds = anchor?.type === 'message' && anchor.readingGroup
                    ? anchor.readingGroup.memberIds : [readingEntry.stepId];
                if (requiredIds.some(id => !viewSteps.some(step => step.id === id))) {
                    if (readingEntry.keepPerspective && activePerspectiveIds.length) return;
                    setPerspectiveIds([]);
                }
                setFieldReveal(undefined);
                setComparisonLabel(undefined);
                comparisonReturn.current = null;
                changeMobilePane('flow', !readingEntry.keepFocus);
            }
            const groupId = readingEntry.groupId;
            if (groupId) {
                setFoldedMessageGroups(current => current.includes(groupId) ? current.filter(id => id !== groupId) : current);
            } else revealMessageGroup(readingEntry.stepId);
            setSelectedStepId(readingEntry.stepId);
            setNotesOpen(false);
        }
    }, [readingEntry, sourceSteps, steps, viewSteps, activePerspectiveIds, setNotesOpen, notesOpen, revealMessageGroup, locateRecordedStep, changeMobilePane]);

    useLayoutEffect(() => {
        if (!readingViewRevision || !readingViewScroll.current) return;
        const scroll = readingViewScroll.current;
        const restore = () => {
            if (containerRef.current) {
                containerRef.current.scrollTop = scroll.top;
                containerRef.current.scrollLeft = scroll.left;
            }
            if (detailScrollRef.current) detailScrollRef.current.scrollTop = scroll.detail;
        };
        restore();
        let frame = requestAnimationFrame(() => {
            restore();
            frame = requestAnimationFrame(() => {
                restore();
                frame = requestAnimationFrame(() => {
                    restore();
                    const focus = scroll.getFocus();
                    if (focus?.isConnected) focus.focus({ preventScroll: true });
                    readingViewScroll.current = undefined;
                });
            });
        });
        return () => cancelAnimationFrame(frame);
    }, [readingViewRevision]);

    useEffect(() => {
        restoreReadingView?.view.restore(restoreReadingView.getFocus);
    }, [restoreReadingView]);

    useLayoutEffect(() => {
        const pane = paneFocusRequest.current;
        if (!pane) return;
        paneFocusRequest.current = null;
        if (previewWidth <= 0 || previewWidth > 800 || rootRef.current?.closest('[hidden]')) return;
        if (pane === 'detail') {
            (notesOpen ? notesHeadingRef : detailHeadingRef).current?.focus({ preventScroll: true });
        } else {
            const row = Array.from(containerRef.current?.querySelectorAll<HTMLElement>('[data-preview-step-id]') ?? [])
                .find(element => element.dataset.previewStepId === resolvedSelectedStepId);
            const target = (row?.matches('button') ? row : row?.querySelector<HTMLButtonElement>('button'))
                ?? rootRef.current?.querySelector<HTMLButtonElement>('.operation-preconditions-list button[aria-pressed="true"]');
            target?.focus({ preventScroll: true });
        }
    }, [mobilePane, previewWidth, resolvedSelectedStepId]);

    useLayoutEffect(() => {
        const request = comparisonFocus.current;
        if (!request) return;
        comparisonFocus.current = undefined;
        const scroll = comparisonScroll.current;
        comparisonScroll.current = undefined;
        if (scroll && containerRef.current) {
            containerRef.current.scrollTop = scroll.scrollTop;
            containerRef.current.scrollLeft = scroll.scrollLeft;
        }
        const target = request === 'comparison' ? comparisonHeadingRef.current
            : request === 'message' ? detailHeadingRef.current
            : request === 'shortcut' ? comparisonShortcutRef.current
            : request.isConnected ? request : descriptionHostRef.current?.querySelector<HTMLButtonElement>('.preview-branch-trigger');
        target?.focus({ preventScroll: true });
    }, [openCheckpoint, mobilePane, detailsVisible, resolvedSelectedStepId]);

    useEffect(() => {
        const onKeyDown = (event: KeyboardEvent) => {
            if (rootRef.current?.closest('[hidden]')) return;
            if (event.defaultPrevented || !event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.isComposing) return;
            if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
            const target = event.target;
            if (target instanceof Element && target.closest('input, textarea, select, [contenteditable="true"], [role="textbox"]')) return;
            if (pdfPanel.isOpen) return;
            const dialogSelector = '[role="dialog"][aria-modal="true"]';
            const dialog = Array.from(document.querySelectorAll(dialogSelector)).at(-1);
            if (dialog && (!allowDialogShortcuts || rootRef.current?.closest(dialogSelector) !== dialog
                || !(target instanceof Node) || !dialog.contains(target))) return;
            event.preventDefault();
            selectAdjacent(event.key === 'ArrowUp' ? -1 : 1);
        };
        window.addEventListener('keydown', onKeyDown);
        return () => window.removeEventListener('keydown', onKeyDown);
    }, [selectAdjacent, pdfPanel.isOpen, allowDialogShortcuts]);

    useEffect(() => {
        detailScrollRef.current?.scrollTo({ top: 0 });
    }, [selectedStep ? readingIdentity(selectedStep) : null]);

    useEffect(() => {
        const container = containerRef.current;
        if (rootRef.current?.closest('[hidden]')) return;
        if (transition.skipReveal.current) { transition.skipReveal.current = false; return; }
        if (!selectionRevealEnabled || companionReaderOpen || (notesOpen && !dockedNotes) || suppressSelectionReveal.current) return;
        if (!container || !resolvedSelectedStepId || container.clientHeight === 0) return;
        // Preconditions live above the diagram and should leave its viewport alone.
        const row = Array.from(container.querySelectorAll<HTMLElement>('[data-preview-step-id]'))
            .find(element => element.dataset.previewStepId === resolvedSelectedStepId);
        if (!row) return;
        const viewport = container.getBoundingClientRect();
        const bounds = row.getBoundingClientRect();
        // Zoom commits inline timeline geometry before browser paint. Use its
        // content coordinates so a cached pre-zoom rectangle cannot lose the
        // selected row when resetting from a smaller scale.
        const contentTop = Number.parseFloat(row.style.top) + Number.parseFloat(row.parentElement?.style.top || '0');
        let rowTop = viewport.top + contentTop - container.scrollTop;
        let rowBottom = rowTop + (Number.parseFloat(row.style.height) || bounds.height);
        // The row includes its complete title, arrow and annotations.
        const topEdge = viewport.top + HEADER_HEIGHT + 12;
        const bottomEdge = viewport.bottom - 20;
        if (readingEntry?.revealFlow && (walkthroughGroup?.memberIds.includes(resolvedSelectedStepId)
            || walkthroughHighlightIds?.has(resolvedSelectedStepId))) {
            const relatedRows = Array.from(container.querySelectorAll<HTMLElement>('[data-walkthrough-related="true"]'));
            const groupHeader = Array.from(container.querySelectorAll<HTMLElement>('[data-preview-group-anchor]'))
                .find(element => element.dataset.previewGroupAnchor === `group:${walkthroughGroup?.id}`);
            if (groupHeader) relatedRows.push(groupHeader);
            const groupedTop = Math.min(rowTop, ...relatedRows.map(element => element.getBoundingClientRect().top));
            const groupedBottom = Math.max(rowBottom, ...relatedRows.map(element => element.getBoundingClientRect().bottom));
            if (groupedBottom - groupedTop <= bottomEdge - topEdge) {
                rowTop = groupedTop;
                rowBottom = groupedBottom;
            }
        }
        const leftEdge = viewport.left + 20;
        const rightEdge = viewport.right - 20;
        let verticalDelta = rowTop < topEdge ? rowTop - topEdge
            : rowBottom > bottomEdge ? rowBottom - bottomEdge : 0;
        const compactSceneEntry = previewWidth > 0 && previewWidth <= 800 && recordedLocateRequest?.intent === 'scene'
            && recordedLocateRequest.stepId === resolvedSelectedStepId;
        if (verticalDelta && (recordedCheckpoint || compactSceneEntry)) {
            const spaceAroundRow = Math.max(0, bottomEdge - topEdge - (rowBottom - rowTop));
            verticalDelta = rowTop - (topEdge + spaceAroundRow / 2);
        }
        // Measure endpoint headers, not the arrow/card midpoint. If both labels
        // cannot fit, keep the receiver visible rather than hiding both ends.
        let horizontalDelta = 0;
        let anchoredToLanes = false;
        const payloadPath = selectedStep?.type === 'generic' ? selectedStep.operation?.payloadFlow?.path : undefined;
        const selectedEndpoints: [string, string] | undefined = selectedStep?.type === 'message'
            ? readingSelectionEndpoints(previewMessageEndpoints(selectedStep, useInstanceLanes), selectedNasPath?.nodes)
            : payloadSelectionEndpoints(payloadPath);
        if (selectedEndpoints) {
            const [source, target] = selectedEndpoints;
            const lanes = Array.from(container.querySelectorAll<HTMLElement>('[data-preview-lane]'));
            const laneHeader = (node: string) => lanes.find(lane => lane.dataset.previewLane === node)
                ?.firstElementChild as HTMLElement | undefined;
            const sourceHeader = laneHeader(source);
            const targetHeader = laneHeader(target);
            if (sourceHeader && targetHeader) {
                anchoredToLanes = true;
                const contentCenter = (header: HTMLElement) => {
                    const rect = header.getBoundingClientRect();
                    return (rect.left + rect.right) / 2 - viewport.left + container.scrollLeft;
                };
                const sourceRect = sourceHeader.getBoundingClientRect();
                const targetRect = targetHeader.getBoundingClientRect();
                const caption = row.querySelector<HTMLElement>('.preview-message-caption > div, .payload-flow-label');
                const captionRect = caption?.getBoundingClientRect();
                const routeRects = payloadPath?.map(node => laneHeader(node)?.getBoundingClientRect());
                const route = routeRects?.length && routeRects.every(rect => !!rect) ? {
                    left: Math.min(...routeRects.map(rect => rect!.left)) - viewport.left + container.scrollLeft,
                    right: Math.max(...routeRects.map(rect => rect!.right)) - viewport.left + container.scrollLeft,
                } : undefined;
                const reveal = revealLaneInterval({
                    source: contentCenter(sourceHeader), target: contentCenter(targetHeader),
                    sourceHalfWidth: sourceRect.width / 2, targetHalfWidth: targetRect.width / 2,
                    viewportWidth: container.clientWidth, contentWidth: container.scrollWidth,
                    currentLeft: container.scrollLeft,
                    route,
                    caption: captionRect ? {
                        left: captionRect.left - viewport.left + container.scrollLeft,
                        right: captionRect.right - viewport.left + container.scrollLeft,
                    } : undefined,
                });
                horizontalDelta = reveal.left - container.scrollLeft;
            }
        }
        if (!anchoredToLanes) {
            horizontalDelta = bounds.width > rightEdge - leftEdge
                ? (bounds.left + bounds.right - leftEdge - rightEdge) / 2
                : bounds.left < leftEdge ? bounds.left - leftEdge
                : bounds.right > rightEdge ? bounds.right - rightEdge : 0;
        }
        if (verticalDelta || horizontalDelta) {
            container.scrollTo({ top: container.scrollTop + verticalDelta, left: container.scrollLeft + horizontalDelta, behavior: 'auto' });
        }
    }, [selectionRevealEnabled, companionReaderOpen, notesOpen, dockedNotes, resolvedSelectedStepId, selectedStep, selectedNasPath, activeNodes, useInstanceLanes, HEADER_HEIGHT, COL_WIDTH, diagramLayout, rightPanelWidth, detailsVisible, readingExpanded, mobilePane, previewWidth, compactSpecificationLayout, effectivePdfPanelWidth, pdfPanel.isOpen, diagramLayoutSize, recordedLocateRequest, recordedCheckpoint, readingEntry, walkthroughHighlightIds, walkthroughGroup]);

// Helper to find node index
    const getNodeIndex = (nodeName: string | undefined) => {
        if (!nodeName) return -1;
        // Try exact match first
        const idx = activeNodes.indexOf(nodeName);
        if (idx !== -1) return idx;

        // Try fuzzy match if exact not found (legacy support)
        if (nodeName.includes('gNB')) return activeNodes.findIndex(n => n.includes('gNB'));
        if (nodeName.includes('AMF')) return activeNodes.findIndex(n => n.includes('AMF'));
        if (nodeName.includes('UE')) return activeNodes.findIndex(n => n.includes('UE'));

        return -1;
    };

    const handleZoomIn = () => setZoom(prev => Math.min(prev + 0.1, 2));
    const handleZoomOut = () => setZoom(prev => Math.max(prev - 0.1, 0.5));
    const handleResetZoom = () => setZoom(1);

    // Handle trackpad/wheel zoom
    useEffect(() => {
        const container = containerRef.current;
        if (!container) return;

        const handleWheel = (e: WheelEvent) => {
            // Check for Ctrl key (Windows/Linux) or Meta key (Mac) for pinch-to-zoom simulation
            // OR if it's a dedicated pinch gesture (some browsers map this to ctrl+wheel)
            if (e.ctrlKey || e.metaKey) {
                e.preventDefault();
                // deltaY is positive for scrolling down (zoom out), negative for scrolling up (zoom in)
                // We invert it so negative delta (scrolling up) adds to zoom
                const sensitivity = 0.002;
                const delta = -e.deltaY * sensitivity;

                setZoom(prev => {
                    const newZoom = prev + delta;
                    return Math.min(Math.max(newZoom, 0.5), 2);
                });
            }
        };

        // passive: false is required to use preventDefault()
        container.addEventListener('wheel', handleWheel, { passive: false });

        return () => {
            container.removeEventListener('wheel', handleWheel);
        };
    }, []);

    const resultNotes = selectedStep?.type === 'message' && selectedStep.capture && !selectedStep.previewRouting
        && selectedStep.id === recordedScenario?.active.resultStepId
        ? flowNotes(sourceSteps).filter(note => note.annotation.evidenceStepIds?.includes(selectedStep.id)
            && notePlacement(note) === 'steps' && !noteStepIds(note).includes(selectedStep.id))
        : [];
    const notesReaderContent = notesOpen ? (
                    <>
                        <div className={dockedNotes ? "description-reader-header" : "flex-none px-5 py-3 bg-white border-b border-slate-100"}>
                            <div className="flex items-center justify-between gap-3">
                                <h2 ref={notesHeadingRef} tabIndex={-1} className="min-w-0 break-words rounded-sm text-sm font-semibold leading-tight text-slate-900 outline-offset-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-600">{descriptionChoice ? 'Descriptions at this location' : contextualNote ? contextualNote.title || 'Flow description' : notesAllOpen ? 'All flow notes' : notesOwnerTitle || 'Flow notes'}</h2>
                                <button type="button" aria-label="Close notes" title="Close notes · Esc" onClick={closeDescription} className="rounded-md p-1.5 text-slate-500 hover:bg-slate-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"><X className="h-3.5 w-3.5" aria-hidden="true" /></button>
                            </div>
                        </div>
                        <div ref={notesScrollRef} data-description-scroll className={`[overflow-anchor:none] ${dockedNotes ? 'description-reader-text custom-scrollbar' : 'preview-detail-scroll min-h-0 flex-1 overflow-y-auto overflow-x-hidden custom-scrollbar px-5 py-4'}`}>
                            {descriptionChoice ? <DescriptionLocationReader notes={choiceNotes} steps={sourceSteps}
                                onShowAll={() => { openNotesIndex(); setNotesAllOpen(true); }}
                                onSelect={(id, trigger) => {
                                    if (!choiceNotes.some(note => note.id === id)) return;
                                    const original = descriptionTrigger.current;
                                    openDescription(id, original?.isConnected ? original : trigger);
                                    descriptionPart.current = { id, key: descriptionChoice.partKey };
                                }} /> : <FlowNotesReader steps={sourceSteps} projectedSteps={viewSteps} referenceSteps={navigableSteps} ownerId={notesScope} ownerTitle={notesOwnerTitle || 'Flow notes'}
                                preferredNoteId={preferredNoteId}
                                focusedNote={contextualNote}
                                proseFirst={notesInSidePane}
                                searchState={notesSearch}
                                onSearchChange={setNotesSearch}
                                selectedNoteId={draftPreview ? activeDescriptionId : undefined}
                                onSelectNote={draftPreview ? onSelectDescription : undefined}
                                onActiveNoteChange={handleActiveNoteChange}
                                spaceOmittedIds={showDescriptions ? descriptionPresentation.spaceOmittedIds : undefined}
                                getLocation={showDescriptions ? id => {
                                    const entry = descriptionPresentation.entries.find(item => item.ids.includes(id)
                                        && descriptionPart.current?.id === id && item.partKey === descriptionPart.current.key)
                                        ?? descriptionPresentation.entries.find(item => item.ids.includes(id));
                                    if (!entry) return undefined;
                                    return {
                                        count: entry.ids.length,
                                        locate: () => locateDescription(id),
                                        showAll: () => setDescriptionChoice({ bindingKey: entry.bindingKey, partKey: entry.partKey }),
                                    };
                                } : undefined}
                                showTitle={false}
                                onShowAll={notesOwnerId !== undefined && !notesAllOpen ? () => setNotesAllOpen(true) : undefined}
                                onOpenField={(id, path) => {
                                    const mapped = projectNoteStepIds([id], sourceSteps, steps);
                                    const match = steps.filter(step => step.type === 'message' && mapped.has(step.id)
                                        && canOpenDescriptionField(step, path));
                                    const message = match.find(step => step.id === id) ?? (match.length === 1 ? match[0] : undefined);
                                    if (!message) return;
                                    locateRecordedStep(message.id);
                                    if (dockedNotes) {
                                        rememberDescription();
                                        notesReturn.current = null;
                                        setNotesOpen(false);
                                    }
                                    setDetailsVisible(true);
                                    changeMobilePane('detail');
                                    setFieldReveal({ stepId: message.id, path });
                                }}
                                onOpenStep={id => {
                                    const mapped = projectNoteStepIds([id], sourceSteps, steps).values().next().value ?? id;
                                    const trigger = descriptionTrigger.current;
                                    selectStep(mapped, Boolean(trigger?.dataset.resultNote || trigger?.dataset.stepDescription));
                                }}
                                onOpenProcedureStep={id => selectStep(id, true)} />}
                        </div>
                    </>
    ) : null;

    const renderMessageGroup = (stepId: string, top: number) => {
        const group = messageGroups.byFirst.get(stepId);
        if (!group) return null;
        const folded = foldedMessageGroups.includes(group.id);
        const first = stepNumbers.get(stepId);
        const last = stepNumbers.get(group.memberIds[group.memberIds.length - 1]);
        const label = group.summary;
        return <div className="pointer-events-none absolute inset-x-0 z-[1]" style={{ top: top - (folded ? 0 : MESSAGE_GROUP_HEIGHT) }}>
            <button type="button" data-preview-group-anchor={`group:${group.id}`} data-discovery-request={group.kind === 'discovery' ? stepId : undefined} aria-expanded={!folded}
                aria-label={`Messages ${first} to ${last}: ${group.title}${label ? `, ${label}` : ''}`}
                onClick={() => toggleMessageGroup(group.id)}
                className="group pointer-events-auto sticky left-2 flex h-10 min-w-0 items-center gap-2.5 rounded-md px-3 text-xs focus-visible:outline-none sm:gap-4 sm:px-6"
                style={{ width: Math.max(0, Math.min(CANVAS_WIDTH, diagramViewport.width || 320) - 16) }}>
                <span aria-hidden="true" className="h-px min-w-2 flex-1 bg-slate-200 group-hover:bg-blue-200" />
                <span data-preview-group-label className="flex min-w-0 items-center gap-2 rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-slate-700 outline-offset-2 transition-colors group-hover:border-blue-200 group-hover:bg-blue-50 group-hover:text-blue-800 group-focus-visible:outline group-focus-visible:outline-2 group-focus-visible:outline-blue-500 motion-reduce:transition-none sm:px-3">
                    <span className="shrink-0 border-r border-slate-200 pr-2 text-[11px] font-medium tabular-nums text-slate-500">{first}–{last}</span>
                    <span className="min-w-0 truncate font-semibold">{group.title}</span>
                    {label && <span className="min-w-0 truncate text-[11px] text-slate-600">{label}</span>}
                    {folded ? <ChevronRight className="h-3.5 w-3.5 shrink-0 text-slate-500 group-hover:text-blue-700" aria-hidden="true" /> : <ChevronDown className="h-3.5 w-3.5 shrink-0 text-slate-500 group-hover:text-blue-700" aria-hidden="true" />}
                </span>
                <span aria-hidden="true" className="h-px min-w-2 flex-1 bg-slate-200 group-hover:bg-blue-200" />
            </button>
        </div>;
    };

    return (
        <div ref={rootRef} data-mobile-pane={mobilePane} data-recorded-comparison={recordedComparison ? 'true' : undefined} data-note-layout={notesInSidePane ? 'side' : undefined} data-preview-kind={draftPreview ? 'draft' : 'reading'} data-compact-draft={draftPreview && previewWidth > 0 && previewWidth <= 800 ? 'true' : undefined} data-pdf-layout={compactSpecificationLayout ? 'compact' : 'wide'} className="callflow-preview flex h-full min-w-0 w-full overflow-hidden bg-slate-50/50 font-sans text-slate-800">
            {/* Left: Diagram Area */}
            <div ref={descriptionHostRef} data-preview-pane="flow" className="flex-1 flex flex-col relative overflow-hidden min-w-0">
                {recordedComparison && recordedScenario && !recordedScenario.scene && <RecordedBranchSummary set={recordedScenario.set} active={recordedScenario.active} onChoose={chooseRecordedBranch}
                    onCompare={trigger => {
                        const point = recordedCheckpoint ?? recordedComparison.checkpoints[0];
                        if (point) openComparison(trigger, point);
                    }} />}
                {draftPreview && <div className="callflow-draft-label pointer-events-none absolute left-5 z-30 rounded border border-slate-200 bg-white/90 px-2 py-1 text-[11px] font-medium text-slate-500 shadow-sm" style={{ top: HEADER_HEIGHT + 8 }}>Draft preview</div>}
                {!!preconditions.length && <details className="operation-preconditions" open>
                    <summary>Preconditions · {preconditions.length}</summary>
                    <div className="operation-preconditions-list">{preconditions.map(step => <button type="button" key={step.id} aria-pressed={(!notesOpen || dockedNotes) && resolvedSelectedStepId === step.id} onClick={() => selectStep(step.id)}>{step.type === 'generic' ? step.title : ''}</button>)}</div>
                </details>}
                {/* Top Right Controls Container */}
                <div className="callflow-preview-toolbar pointer-events-none [&>*]:pointer-events-auto absolute right-6 z-30 flex items-start gap-3" style={{ top: HEADER_HEIGHT + 8 }}>
                    {recordedComparison && <div className="preview-checkpoint-tools flex min-w-0 items-center gap-1.5 text-xs">
                        <span role="status" className="min-w-0 flex-1 font-medium text-slate-600">
                            {movedToBranchPoint && 'No matching step · '}{recordedCheckpoint?.label}
                        </span>
                        {!notesOpen && checkpointNotes.length > 0 && <button type="button" onClick={event => openDescription(checkpointNotes[0].id, event.currentTarget)}
                            title={checkpointNotes[0].title} className="inline-flex h-8 shrink-0 items-center gap-1 rounded px-1.5 font-medium text-slate-700 hover:bg-slate-100 focus-visible:outline-blue-700">
                            <FileText className="h-3.5 w-3.5" aria-hidden="true" />Source {checkpointNotes.length > 1 ? 'notes' : 'note'}
                        </button>}
                    </div>}
                    <PreviewPerspectiveMenu options={perspectiveOptions} value={activePerspectiveIds}
                        visibleMessageCount={perspectiveProjection.visibleMessageCount}
                        totalMessageCount={perspectiveProjection.totalMessageCount}
                        onChange={value => {
                            transition.prepare(resolvedSelectedStepId);
                            const nextProjection = projectPreviewPerspective(steps, value, useInstanceLanes);
                            const nextVisible = steps.filter(step => nextProjection.visibleStepIds.has(step.id));
                            const nextPreconditions = nextVisible.filter(step => step.type === 'generic' && step.operation?.phase === 'precondition');
                            const nextTimeline = nextVisible.filter(step => !isFlowNote(step) && (step.type !== 'generic' || step.operation?.phase !== 'precondition'));
                            setSelectedStepId(retainStepSelection(navigableSteps, [...nextPreconditions, ...nextTimeline], resolvedSelectedStepId));
                            setPerspectiveIds(value);
                        }} />
                    <PreviewScenarioMenu value={scenarioOptions} sbiCount={sbiCount}
                        onCopyRecording={onCopyRecording}
                        onCopyWalkthroughOutlines={onCopyWalkthroughOutlines}
                        recordedScenario={recordedScenario && { ...recordedScenario, onChange: chooseRecordedBranch }} onLocateRecordedStep={locateRecordedStep}
                        hasRecordedScp={sourceSteps.some(step => step.type === 'message' &&
                            [step.source, step.target, step.capture?.via].includes('SCP'))}
                        displayOptions={[...(displayOptions ?? []), ...(flowNotes(sourceSteps).some(note => note.annotation.targetStepIds?.length || (note.annotation.placement && note.annotation.placement.kind !== 'steps')) ? [{ id: 'descriptions', label: 'Descriptions', checked: showDescriptions, onChange: setShowDescriptions }] : [])]} variantControls={variantControls}
                        captureView={sourceSteps.some(step => step.type === 'message' && Boolean(step.capture))}
                        {...scpCounts} onChange={value => {
                        transition.prepare(resolvedSelectedStepId);
                        setSelectedStepId(retainStepSelection(steps, applyPreviewScenario(sourceSteps, value), resolvedSelectedStepId));
                        if (onScenarioOptionsChange) onScenarioOptionsChange(value);
                        else setLocalOptions(value);
                    }} />
                    {/* Zoom Controls */}
                    <div className="callflow-preview-tools flex flex-col gap-2 rounded-lg border border-slate-200 bg-white/90 p-1.5 shadow-sm backdrop-blur">
                        <button ref={notesTriggerRef ?? localNotesTriggerRef} type="button" onClick={() => { onResumeMessageReading?.(); if (!restoreDescription()) openNotesIndex(); }} aria-label={returningToDescription ? 'Return to description' : 'Open flow notes'} aria-expanded={notesOpen && !contextualNote && !descriptionChoice} title={returningToDescription ? 'Return to description' : 'Flow notes'} className="inline-flex items-center p-1.5 hover:bg-slate-100 rounded-md text-slate-600 transition-colors">
                            <FileText className="w-4 h-4" aria-hidden="true" />
                        </button>
                        <div className="h-px bg-slate-200 my-0.5" />
                        <button onClick={handleZoomIn} className="p-1.5 hover:bg-slate-100 rounded-md text-slate-600 transition-colors" title="Zoom In">
                            <ZoomIn className="w-4 h-4" />
                        </button>
                        <button onClick={handleZoomOut} className="p-1.5 hover:bg-slate-100 rounded-md text-slate-600 transition-colors" title="Zoom Out">
                            <ZoomOut className="w-4 h-4" />
                        </button>
                        <div className="h-px bg-slate-200 my-0.5" />
                        <button onClick={handleResetZoom} className="p-1.5 hover:bg-slate-100 rounded-md text-slate-600 transition-colors" title="Reset Zoom">
                            <RotateCcw className="w-4 h-4" />
                        </button>
                        <div className="h-px bg-slate-200 my-0.5" />
                        <button disabled={exportingDiagram} onClick={async () => {
                            if (!containerRef.current) return;
                            setExportingDiagram(true);
                            setExportedImage(null);
                            setExportNotice('Exporting visible area…');
                            try {
                                const dataUrl = await exportDiagramViewport(containerRef.current);
                                const perspectiveName = activePerspectiveIds.length
                                    ? perspectiveOptions.filter(option => activePerspectiveIds.includes(option.id)).map(option => option.label).join('-')
                                    : 'end-to-end';
                                setExportedImage({ url: dataUrl, name: `${steps[0]?.procedureTitle || 'signaling-flow'}-${perspectiveName}-view.png`.replace(/\s+/g, '_') });
                                setExportNotice('Visible area exported as PNG.');
                            } catch (error) {
                                setExportNotice(error instanceof Error ? error.message : 'Export failed. Please try again.');
                            } finally { setExportingDiagram(false); }
                        }} aria-label="Export PNG" aria-busy={exportingDiagram} className="p-1.5 hover:bg-slate-100 rounded-md text-slate-600 transition-colors" title="Export visible area as PNG">
                            <Download className="w-4 h-4" />
                        </button>
                        {recordedComparison && <button type="button" disabled={!selectedStep} aria-label="Open message details" title="Message details"
                            onClick={() => { setDetailsVisible(true); changeMobilePane('detail'); }}
                            className="callflow-compact-details hidden rounded-md p-1.5 text-slate-600 hover:bg-slate-100 focus-visible:outline-blue-700 disabled:opacity-40">
                            <PanelRightOpen className="h-4 w-4" aria-hidden="true" />
                        </button>}
                        {!draftPreview && <button type="button" onClick={() => { if (companionReaderOpen) { onResumeMessageReading?.(); setDetailsVisible(true); } else setDetailsVisible(value => !value); }} className="callflow-mobile-desktop-toggle p-1.5 hover:bg-slate-100 rounded-md text-slate-600 transition-colors" title={detailsVisible ? 'Hide message details' : 'Show message details'} aria-label={detailsVisible ? 'Hide message details' : 'Show message details'} aria-pressed={detailsVisible}>
                            {detailsVisible ? <PanelRightClose className="w-4 h-4" /> : <PanelRightOpen className="w-4 h-4" />}
                        </button>}
                    </div>
                    {exportNotice && <div role="status" className="max-w-52 rounded border border-slate-200 bg-white px-3 py-2 text-xs text-slate-600 shadow-sm">{exportNotice}
                        {exportedImage && <a href={exportedImage.url} download={exportedImage.name} className="mt-2 block font-medium text-blue-600 underline">Download PNG</a>}
                    </div>}
                    {!draftPreview && <div className="callflow-mobile-tabs" role="group" aria-label="Flow view mode">
                        <button type="button" aria-pressed={mobilePane === 'flow'} onClick={() => changeMobilePane('flow')} className={clsx(mobilePane === 'flow' ? 'is-active' : '')}>
                            <MessageSquare className="h-3.5 w-3.5" />Flow
                        </button>
                        <button type="button" aria-pressed={mobilePane === 'detail'} disabled={!selectedStep} onClick={() => { onResumeMessageReading?.(); setDetailsVisible(true); changeMobilePane('detail'); }} className={clsx(mobilePane === 'detail' ? 'is-active' : '')}>
                            <FileText className="h-3.5 w-3.5" />Details
                        </button>
                    </div>}
                </div>

                <div ref={containerRef} className="callflow-diagram-scroll flex-1 overflow-auto relative custom-scrollbar" style={{ overflowAnchor: 'none', scrollPaddingTop: HEADER_HEIGHT + 56 }}>
                    <div
                        className="relative bg-white/40 min-h-full"
                        ref={descriptionCanvasRef}
                        data-preview-scale={zoom}
                        data-preview-lane-width={COL_WIDTH}
                        data-preview-layout="measured"
                        data-preview-timeline-height={diagramLayout.totalHeight}
                        style={{
                            width: `${CANVAS_WIDTH}px`,
                            height: `${Math.max(HEADER_HEIGHT + TOP_PADDING + diagramLayout.totalHeight + 40 * zoom, 600)}px`
                        }}
                    >
                        {/* Background Grid/Lifelines */}
                        <div className="absolute top-0 bottom-0 left-0 right-0 z-0 pointer-events-none">
                            {showDescriptions && <DescriptionSurfaces presentation={descriptionPresentation} />}
                            {activeNodes.map((node, i) => (
                                <div
                                    key={`line-${node}`}
                                    data-preview-lane-motion={`line:${node}`}
                                    className="absolute top-0 bottom-0 flex justify-center"
                                    style={{
                                        left: laneCenter(i) - laneWidth(i) / 2,
                                        width: laneWidth(i),
                                    }}
                                >
                                    <div className="h-full w-px bg-slate-100" />
                                </div>
                            ))}
                        </div>

                        {/* Sticky Header Row */}
                        <div
                            className="sticky top-0 z-20 bg-slate-50/90 backdrop-blur-md border-b border-slate-200 flex items-center shadow-sm"
                            style={{ height: HEADER_HEIGHT }}
                        >
                            {activeNodes.map((node, i) => (
                                <div
                                    key={node}
                                    data-preview-lane={node}
                                    data-preview-lane-motion={`header:${node}`}
                                    className="absolute flex justify-center"
                                    style={{
                                        left: laneCenter(i) - laneWidth(i) / 2,
                                        width: laneWidth(i),
                                    }}
                                >
                                    <div
                                        className={node === 'TestDriver'
                                            ? "bg-violet-50 border-2 border-violet-200 rounded-xl shadow-[0_2px_8px_-2px_rgba(124,58,237,0.12)] font-bold text-violet-800 tracking-wide flex items-center justify-center transition-colors select-none"
                                            : "bg-white border-2 border-slate-100 rounded-xl shadow-[0_2px_8px_-2px_rgba(0,0,0,0.05)] font-bold text-slate-600 tracking-wider flex items-center justify-center transition-colors select-none"}
                                        style={{
                                            fontSize: `${diagramLayout.headerSize}px`,
                                            padding: `${8 * zoom}px ${12 * zoom}px`,
                                            width: laneWidth(i),
                                            whiteSpace: 'nowrap',
                                        }}
                                    >
                                        <span className="min-w-0 text-center" title={node === 'TestDriver' ? 'Local test trigger; not a 5GC network function or an Ericsson node.' : displayNode(node)}>{displayNode(node)}</span>
                                    </div>
                                </div>
                            ))}
                        </div>

                        {/* Messages */}
                        <div
                            className="absolute left-0 right-0 z-10"
                            style={{ top: HEADER_HEIGHT + TOP_PADDING }}
                        >
                            {perspectiveProjection.visibleMessageCount === 0 && activePerspectiveIds.length > 0 && <div role="status" className="absolute inset-x-0 top-4 z-20 flex justify-center px-4">
                                <div className="flex max-w-md flex-wrap items-center justify-center gap-x-2 gap-y-1 rounded-md border border-slate-200 bg-white px-3 py-2 text-center text-sm text-slate-600 shadow-sm">
                                    <span>No messages for these nodes</span>
                                    <button type="button" onClick={() => setPerspectiveIds([])} className="font-medium text-blue-700 underline decoration-blue-300 underline-offset-2 hover:text-blue-800">Show E2E</button>
                                </div>
                            </div>}
                            {visibleTimeline.map(({ step, index }) => {
                                const isDescriptionRelated = relatedNoteSteps.has(step.id);
                                const originalStepNumber = stepNumbers.get(step.id) ?? index + 1;
                                const rowLayout = diagramLayout.rows[index];
                                const rowTop = diagramLayout.offsets[index];
                                if (rowLayout.kind === 'message-group') return <Fragment key={step.id}>{renderMessageGroup(step.id, rowTop)}</Fragment>;
                                if (step.type === 'generic') {
                                    const payloadFlow = step.operation?.payloadFlow;
                                    if (payloadFlow && payloadFlow.path.length > 1) {
                                        const pathIndices = payloadFlow.path.map(getNodeIndex);
                                        if (pathIndices.every(lane => lane >= 0)) {
                                            const flowLabel = layoutInput[index].title;
                                            return <button key={step.id} type="button" className="payload-flow-timeline-step"
                                                data-preview-step-id={step.id} data-payload-flow-direction={payloadFlow.direction} data-description-related={isDescriptionRelated || undefined}
                                                data-payload-packet-count={payloadFlow.packetCount} aria-pressed={(!notesOpen || dockedNotes) && resolvedSelectedStepId === step.id}
                                                aria-label={`${originalStepNumber}. ${flowLabel}: ${payloadFlow.path.join(' to ')}`}
                                                title={`${flowLabel}: ${payloadFlow.path.join(' → ')}`} onClick={() => selectStep(step.id)}
                                                style={{ top: rowTop, left: 0, width: CANVAS_WIDTH,
                                                    height: rowLayout.height, fontSize: Math.max(11, 12 * zoom) }}>
                                                <span className="payload-flow-label" style={{ ...payloadCaptionPosition(pathIndices, diagramLayout.centers, CANVAS_WIDTH, diagramViewport.width, rowLayout.boxWidth), width: rowLayout.boxWidth,
                                                    fontSize: rowLayout.titleSize, lineHeight: `${rowLayout.titleLineHeight}px` }}><span className="operation-step-number" style={{ fontSize: diagramLayout.numberSize }}>{originalStepNumber}.</span><span>{diagramTextLines(rowLayout.title.lines)}</span></span>
                                                <span className="payload-flow-route" aria-hidden="true" style={{ top: rowLayout.arrowY + 8 }}>
                                                    {payloadFlow.path.slice(0, -1).map((node, hopIndex) => {
                                                        const from = pathIndices[hopIndex];
                                                        const to = pathIndices[hopIndex + 1];
                                                        const forward = to > from;
                                                        const left = (laneCenter(Math.min(from, to)) + laneCenter(Math.max(from, to))) / 2;
                                                        const width = Math.abs(laneCenter(to) - laneCenter(from));
                                                        const Arrow = forward ? ArrowRight : ArrowLeft;
                                                        return <span key={`${node}-${payloadFlow.path[hopIndex + 1]}`} className="payload-flow-segment"
                                                            style={{ left: left - width / 2, width }}>
                                                            <span className="payload-flow-line" />
                                                            <Arrow className={clsx('payload-flow-arrow', forward ? 'is-forward' : 'is-reverse')} />
                                                        </span>;
                                                    })}
                                                </span>
                                            </button>;
                                        }
                                    }

                                    const StepIcon = step.operation?.kind === 'wait' ? Clock3 : step.operation?.kind === 'configuration' ? SlidersHorizontal : Terminal;
                                    return <button key={step.id} type="button" className="operation-timeline-step" data-preview-step-id={step.id} data-description-related={isDescriptionRelated || undefined} data-kind={step.operation?.kind} aria-label={`${originalStepNumber}. ${operationLabel(step)} ${step.title}`} aria-pressed={(!notesOpen || dockedNotes) && resolvedSelectedStepId === step.id} title={`${step.title}${operationWaitSummary(step) ? ` · ${operationWaitSummary(step)}` : ''}`} onClick={() => selectStep(step.id)} style={{ top: rowTop, left: rowLayout.boxLeft, width: rowLayout.boxWidth, height: rowLayout.height - 8, fontSize: diagramLayout.titleSize }}>
                                        <small><span className="operation-step-number">{originalStepNumber}.</span><StepIcon aria-hidden="true" /><span>{diagramTextLines(rowLayout.annotationText?.lines ?? [])}</span></small>
                                        <strong style={{ lineHeight: `${diagramLayout.titleLineHeight}px` }}>{diagramTextLines(rowLayout.title.lines)}</strong>
                                    </button>;
                                }

                                // Determine Source and Target using helper or Instance Lanes logic
                                let source, target;
                                if (useInstanceLanes) {
                                    [source, target] = previewMessageEndpoints(step, true);
                                } else {
                                    const res = getStepNodes(step as MessageStep);
                                    source = res.source;
                                    target = res.target;
                                }

                                const sourceIdx = getNodeIndex(source);
                                const targetIdx = getNodeIndex(target);
                                const isSuccess = step.styleVariant === 'success';

                                // Coordinates
                                const x1 = laneCenter(sourceIdx);
                                const x2 = laneCenter(targetIdx);
                                const y = rowTop;
                                const isSelected = (!notesOpen || dockedNotes) && resolvedSelectedStepId === step.id;

                                if (sourceIdx === -1 || targetIdx === -1) {
                                    // Special case for 'Success' or global steps
                                    if (isSuccess) {
                                        return (
                                            <button
                                                type="button"
                                                key={step.id}
                                                data-preview-step-id={step.id}
                                                data-description-related={isDescriptionRelated || undefined}
                                                className="preview-global-message absolute w-full flex justify-center cursor-pointer group"
                                                aria-label={`${originalStepNumber}. ${presentationFor(step).diagramName}`}
                                                aria-pressed={isSelected}
                                                style={{ top: y }}
                                                onClick={() => selectStep(step.id)}
                                            >
                                                <div
                                                    className={clsx(
                                                        "rounded-[10px] font-bold shadow-sm border transition-all flex items-center space-x-2 transform group-hover:scale-105 duration-200 select-none backdrop-blur-sm",
                                                        isSelected
                                                            ? "bg-emerald-50/90 text-emerald-700 border-emerald-300 ring-1 ring-emerald-500/20 shadow-emerald-500/10"
                                                            : "bg-white/90 text-emerald-600 border-emerald-100 shadow-sm hover:shadow-md hover:border-emerald-200",
                                                    )}
                                                    style={{
                                                        padding: `${5 * zoom}px ${16 * zoom}px`,
                                                        fontSize: `${Math.max(10, 12 * zoom)}px`,
                                                    }}
                                                >
                                                    <CheckCircle2 style={{ width: 16 * zoom, height: 16 * zoom }} />
                                                    <span>{presentationFor(step).diagramName}</span>
                                                </div>
                                            </button>
                                        );
                                    }

                                    return null;
                                }

                                const httpInfo = presentationFor(step).http;
                                const nasCaption = presentationFor(step).nas?.caption;
                                const isWalkthroughRelated = walkthroughHighlightIds?.has(step.id) || walkthroughGroup?.memberIds.includes(step.id);
                                const arrowColor = isWalkthroughRelated ? '#2563eb' : isSelected || isDescriptionRelated ? '#3b82f6' : '#94a3b8';
                                const arrowMarkerId = `${arrowMarkerNamespace}-${index}`;
                                const httpKindLabel = httpInfo ? httpInfo.kind === 'request' ? 'Request' : httpInfo.kind === 'response' ? 'Response' : 'Headers not fully decoded' : undefined;
                                const width = rowLayout.arrowWidth;
                                const left = rowLayout.arrowLeft;
                                const isRight = x2 > x1;
                                const caption = { center: rowLayout.boxLeft + rowLayout.boxWidth / 2 - left, width: rowLayout.boxWidth };
                                const messageNotes = showDescriptions ? messageNoteEntries.get(step.id) : undefined;
                                const messageContentHeight = rowLayout.height - (messageNotes ? MESSAGE_NOTE_HEIGHT : 0);
                                return (
                                    <Fragment key={step.id}>
                                    {renderMessageGroup(step.id, rowTop)}
                                    <div
                                        data-preview-step-id={step.id}
                                        data-walkthrough-related={isWalkthroughRelated || undefined}
                                        data-description-related={isDescriptionRelated || undefined}
                                        title={`${httpKindLabel ? `HTTP ${httpKindLabel} · ` : ''}${presentationFor(step).diagramName}${nasCaption ? ` · ${nasCaption}` : ''}`}
                                        data-preview-identity={readingIdentity(step)}
                                        className="absolute group"
                                        style={{
                                            left: left,
                                            top: y,
                                            width: width,
                                            height: rowLayout.height
                                        }}
                                        onClick={(e) => {
                                            e.stopPropagation();
                                            selectStep(step.id);
                                        }}
                                    >
                                        {isWalkthroughRelated && <div aria-hidden="true" className="pointer-events-none absolute rounded bg-blue-50/80"
                                            style={{ left: Math.min(-4, rowLayout.boxLeft - left), top: 2,
                                                right: Math.min(-4, left + width - rowLayout.boxLeft - rowLayout.boxWidth),
                                                height: messageContentHeight - 5 }} />}
                                        {/* Hit Area */}
                                        <button
                                            type="button"
                                            className="preview-message-hit-area absolute cursor-pointer z-20"
                                            style={{ left: Math.min(-8, rowLayout.boxLeft - left), top: 0, width: Math.max(width + 16, rowLayout.boxLeft + rowLayout.boxWidth - left - Math.min(-8, rowLayout.boxLeft - left)), height: messageContentHeight - 4 }}
                                            aria-label={`${originalStepNumber}. ${presentationFor(step).diagramName}, ${displayNode(source)} to ${displayNode(target)}${nasCaption ? `; ${nasCaption}` : ''}`}
                                            aria-pressed={isSelected}
                                        />

                                        {/* SVG Line & Arrow */}
                                        <svg className="absolute top-0 left-0 w-full h-full pointer-events-none overflow-visible z-10">
                                            <defs>
                                                <marker
                                                    id={arrowMarkerId}
                                                    markerWidth={12 * zoom}
                                                    markerHeight={12 * zoom}
                                                    refX={10 * zoom}
                                                    refY={6 * zoom}
                                                    orient="auto"
                                                    markerUnits="userSpaceOnUse"
                                                >
                                                    <path d={`M${2*zoom},${2*zoom} L${10*zoom},${6*zoom} L${2*zoom},${10*zoom} L${4*zoom},${6*zoom} Z`} fill={arrowColor} />
                                                </marker>
                                            </defs>
                                            {rowLayout.self ? <path
                                                d={`M${x1 - left},${rowLayout.arrowY} H${rowLayout.loopDirection > 0 ? width : 0} V${rowLayout.arrowY + 18} H${x1 - left}`}
                                                fill="none" stroke={arrowColor} strokeWidth={isSelected || isWalkthroughRelated ? 2 * zoom : 1.5 * zoom}
                                                markerEnd={`url(#${arrowMarkerId})`} data-preview-self-loop="true"
                                            /> : <line
                                                x1={isRight ? 0 : width} y1={rowLayout.arrowY}
                                                x2={isRight ? width : 0} y2={rowLayout.arrowY}
                                                stroke={arrowColor} strokeWidth={isSelected || isWalkthroughRelated ? 2 * zoom : 1.5 * zoom}
                                                strokeDasharray={httpInfo?.kind === 'response' ? `${4*zoom} ${3*zoom}` : "0"}
                                                markerEnd={`url(#${arrowMarkerId})`} className="transition-colors duration-300"
                                            />}
                                        </svg>

                                        {/* Names and metadata share the canvas surface; white backplates
                                            would cut visible strips through description range paper. */}
                                        <div className="preview-message-caption absolute flex justify-center z-30 pointer-events-none" style={{ top: 8, left: caption.center, transform: 'translateX(-50%)', width: caption.width }}>
                                            <div className={clsx(
                                                "rounded px-1.5 font-medium transition-colors duration-150 flex items-baseline max-w-full select-none",
                                                isSelected || isDescriptionRelated || isWalkthroughRelated
                                                    ? "text-blue-700"
                                                    : "text-slate-600 group-hover:text-blue-600"
                                            )}
                                            style={{
                                                fontSize: `${diagramLayout.titleSize}px`,
                                                lineHeight: `${diagramLayout.titleLineHeight}px`,
                                                gap: `${4 * zoom}px`
                                            }}
                                            >
                                                <span className={clsx(
                                                    "font-bold shrink-0",
                                                    isSelected ? "text-blue-600" : "text-slate-400 group-hover:text-blue-500"
                                                )}
                                                style={{ fontSize: `${diagramLayout.numberSize}px`, width: diagramLayout.numberGutter - 4 * zoom, textAlign: 'right' }}
                                                >
                                                    {originalStepNumber}.
                                                </span>
                                                <span className="preview-message-name">{diagramTextLines(rowLayout.title.lines)}</span>
                                            </div>
                                        </div>
                                        {rowLayout.annotationText && <div className={clsx('preview-message-annotation absolute text-center pointer-events-none', rowLayout.annotationKind === 'nas' && 'preview-nas-caption', isSelected ? 'text-blue-600' : 'text-slate-600')}
                                            style={{ top: rowLayout.annotationTop, left: caption.center, width: caption.width, transform: 'translateX(-50%)', fontSize: diagramLayout.annotationSize, lineHeight: `${diagramLayout.annotationLineHeight}px` }}>
                                            <span className="px-1">{diagramTextLines(rowLayout.annotationText.lines)}</span>
                                        </div>}
                                        {messageNotes && <div className="pointer-events-none absolute z-30 flex justify-center" style={{ top: messageContentHeight, left: messageNotes.x - left, width: messageNotes.width }}>
                                            <button type="button" data-description-entry={messageNotes.id} data-message-note-entry={step.id}
                                                data-description-ids={JSON.stringify(messageNotes.ids)} data-description-part={messageNotes.partKey}
                                                aria-label={`Message ${originalStepNumber} notes: ${messageNotes.topicTitles.join('; ')}`}
                                                title={messageNotes.topicTitles.join('\n')}
                                                aria-controls={descriptionReaderId}
                                                aria-expanded={notesOpen && (descriptionChoice?.bindingKey === messageNotes.bindingKey || messageNotes.ids.includes(focusedNoteId ?? ''))}
                                                className="pointer-events-auto inline-flex h-6 min-w-0 max-w-full items-center gap-1.5 rounded px-1.5 text-xs font-medium text-slate-600 hover:bg-slate-100 hover:text-blue-700 focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-600 aria-expanded:text-blue-700"
                                                onClick={event => {
                                                    event.stopPropagation();
                                                    if (messageNotes.ids.length === 1) openDescription(messageNotes.id, event.currentTarget);
                                                    else openDescriptionGroup(messageNotes, event.currentTarget);
                                                }}>
                                                <FileText aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
                                                <span className="truncate">{messageNotes.label}</span>
                                                <ChevronRight aria-hidden="true" className="h-3 w-3 shrink-0" />
                                            </button>
                                        </div>}

                                    </div>
                                    </Fragment>
                                );
                            })}
                        </div>
                        {branchRow && recordedDecision && decisionPoint && recordedScenario && <div className="pointer-events-none absolute inset-x-0 z-20"
                            style={{ top: HEADER_HEIGHT + TOP_PADDING + diagramLayout.offsets[decisionIndex] + branchRow.height }}>
                            <div ref={inlineBranchRef} className="sticky left-2 right-2 flex justify-center pb-2"
                                style={{ width: branchWidth, marginLeft: branchLeft }}>
                                <RecordedBranchSelector set={recordedScenario.set} active={recordedScenario.active}
                                    decision={recordedDecision.label} checkpoint={decisionPoint} notes={branchNotes}
                                    onChoose={chooseRecordedBranch} onReadNote={openDescription}
                                    onCompare={trigger => openComparison(trigger, decisionPoint)} />
                            </div>
                        </div>}
                    </div>
                </div>
                        {showDescriptions && <DescriptionLayer host={descriptionHostRef} canvasRef={descriptionCanvasRef} presentation={descriptionPresentation}
                            activeId={draftPreview ? activeDescriptionId : notesOpen ? activeNoteId : undefined}
                            expandedId={notesOpen && !descriptionChoice ? readingDescriptionId : undefined}
                            choiceKey={descriptionChoice?.bindingKey} readerId={descriptionReaderId} onOpen={openDescription}
                            onOpenGroup={openDescriptionGroup} />}
                {dockedNotes && <section id={descriptionReaderId} className="callflow-description-reader" data-contextual-note={!!contextualNote || undefined} aria-label="Description reader" onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); closeDescription(); } }}>{notesReaderContent}</section>}
            </div>

            {detailsVisible && <>
            {/* Resizer Handle (Left) */}
            <div
                className="callflow-preview-detail-resizer w-1 shrink-0 bg-slate-200 hover:bg-blue-400 cursor-col-resize z-40 flex items-center justify-center group relative select-none"
                onPointerDown={(event) => startResizing(event, 'description')}
                onLostPointerCapture={(event) => stopResizing(event.pointerId)}
                style={{ touchAction: 'none' }}
                role="separator"
                aria-label="Resize step details"
                aria-orientation="vertical"
                aria-valuemin={minimumDetailsWidth}
                aria-valuemax={Math.ceil(Math.max(detailsPanelWidth, rootRef.current ? maxSidePanelWidth(rootRef.current.clientWidth, pdfPanel.isOpen ? effectivePdfPanelWidth : 0, pdfPanel.isOpen ? 2 : 1, minimumDetailsWidth) : rightPanelWidth))}
                aria-valuenow={Math.round(previewWidth ? detailsPanelWidth : rightPanelWidth)}
                tabIndex={0}
                onKeyDown={(event) => {
                    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
                    event.preventDefault();
                    setReadingExpanded(false);
                    const rootWidth = rootRef.current?.clientWidth || 1280;
                    const pdfSpace = pdfPanel.isOpen ? effectivePdfPanelWidth : 0;
                    const maxWidth = maxSidePanelWidth(rootWidth, pdfSpace, pdfPanel.isOpen ? 2 : 1, minimumDetailsWidth);
                    setRightPanelWidth(Math.max(minimumDetailsWidth, Math.min(maxWidth, (previewWidth ? detailsPanelWidth : rightPanelWidth) + (event.key === 'ArrowLeft' ? 32 : -32))));
                }}
            >
                 {/* Hit area expansion */}
                 <div className="absolute inset-y-0 -left-2 -right-2 z-50 cursor-col-resize" />

                 {/* Handle Icon */}
                 <div className="w-4 h-8 bg-white border border-slate-200 rounded-full shadow-sm flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity absolute pointer-events-none">
                     <GripVertical className="w-3 h-3 text-slate-400" />
                 </div>
            </div>

            {/* Right: Details Panel */}
            <div
                id={notesOpen && !dockedNotes ? descriptionReaderId : undefined}
                data-preview-pane="detail"
                data-walkthrough-field={Boolean(walkthroughHighlightIds?.size && fieldReveal) || undefined}
                onKeyDown={event => {
                    if (event.key !== 'Escape' || pdfPanel.isOpen) return;
                    if (notesOpen) { event.preventDefault(); closeDescription(); }
                    else if (openCheckpoint) { event.preventDefault(); closeComparison(); }
                }}
                className="callflow-preview-detail flex min-w-0 flex-col bg-white border-l border-slate-200 z-30 shrink-0"
                style={{ width: detailsPanelWidth, maxWidth: '80%' }}
            >
                {notesOpen && !dockedNotes ? (
                    notesReaderContent
                ) : openCheckpoint && recordedScenario?.onInspect ? (
                    <RecordedBranchComparison set={recordedScenario.set} active={recordedScenario.active} checkpoint={openCheckpoint}
                        headingRef={comparisonHeadingRef} onCheckpoint={point => setComparisonLabel(point.label)}
                        onInspect={(id, stepId) => recordedScenario.onInspect?.(id, stepId, openCheckpoint.label)} onClose={closeComparison} />
                ) : selectedStep ? (
                    <>
                        {/* Header Info */}
                        <div className="flex-none border-b border-slate-200 bg-white px-6 py-3">
                            <div className="mb-2 flex flex-wrap items-center gap-2">
                                <button type="button" className={clsx('callflow-mobile-back', (notesInSidePane || fieldReveal) && descriptionReturn.current && 'callflow-note-return')} aria-label={descriptionReturn.current ? 'Return to description' : 'Back to flow diagram'} title={descriptionReturn.current ? 'Return to description' : 'Back to flow diagram'} onClick={() => { if (!restoreDescription()) { setFieldReveal(undefined); changeMobilePane('flow'); } }}>
                                    <ArrowLeft className="h-4 w-4" /><span>{descriptionReturn.current ? 'Description' : 'Flow'}</span>
                                </button>
                                <nav aria-label="Step navigation" className="inline-flex shrink-0 items-stretch rounded-md border border-slate-300">
                                    <button type="button" aria-label="Previous step" aria-keyshortcuts="Alt+ArrowUp" title="Previous step · Alt + ↑" disabled={selectedMessageIndex <= 0} onClick={() => selectAdjacent(-1)} className={clsx(detailToolbarButton, 'rounded-l')}><ChevronLeft className="h-4 w-4" aria-hidden="true" /></button>
                                    <span className="grid min-w-14 place-items-center whitespace-nowrap border-x border-slate-200 bg-slate-50 px-2 text-xs tabular-nums text-slate-700" aria-live="polite" aria-atomic="true">
                                        <span className="sr-only">Item </span><span>{selectedMessageIndex + 1} / {navigableSteps.length}</span>
                                    </span>
                                    <button type="button" aria-label="Next step" aria-keyshortcuts="Alt+ArrowDown" title="Next step · Alt + ↓" disabled={selectedMessageIndex < 0 || selectedMessageIndex >= navigableSteps.length - 1} onClick={() => selectAdjacent(1)} className={clsx(detailToolbarButton, 'rounded-r')}><ChevronRight className="h-4 w-4" aria-hidden="true" /></button>
                                </nav>
                                <div role="group" aria-label="Reading actions" className="ml-auto flex shrink-0 items-center gap-1">
                                    {onCopyMessageLink && selectedStep.type === 'message' && selectedStep.capture && !selectedStep.previewRouting &&
                                        <button type="button" aria-label="Copy message link" title="Copy message link" onClick={() => onCopyMessageLink(selectedStep)}
                                            className={clsx(detailToolbarButton, 'rounded-md')}><Link2 className="h-4 w-4" aria-hidden="true" /></button>}
                                    <button type="button" aria-label={readingExpanded ? 'Collapse reading area' : 'Expand reading area'} aria-pressed={readingExpanded} title={readingExpanded ? 'Collapse reading area' : 'Expand reading area'} onClick={() => setReadingExpanded(value => !value)} className={clsx(detailToolbarButton, 'rounded-md aria-pressed:bg-slate-100 aria-pressed:text-slate-900')}>
                                        {readingExpanded ? <Minimize2 className="h-4 w-4" aria-hidden="true" /> : <Maximize2 className="h-4 w-4" aria-hidden="true" />}
                                    </button>
                                </div>
                            </div>
                            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                                <h2 ref={detailHeadingRef} tabIndex={-1} className={clsx('min-w-0 text-slate-900 leading-tight [overflow-wrap:anywhere]', selectedStep.type === 'generic' && selectedStep.annotation ? 'text-sm font-medium' : 'text-lg font-bold')}>
                                    {selectedStep.type === 'message' ? presentationFor(selectedStep).detailName : selectedStep.operation?.payloadFlow ? `${selectedStep.operation.payloadFlow.direction === 'UL' ? 'Uplink' : 'Downlink'} payload` : selectedStep.title}
                                </h2>
                                <span className="max-w-full rounded-md border border-slate-200 bg-slate-100 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider text-slate-600 [overflow-wrap:anywhere]">
                                    {selectedStep.type === 'message' ? selectedStep.protocol || 'System' : selectedStep.annotation ? 'Description' : selectedStep.operation?.payloadFlow ? 'Payload' : `${selectedStep.operation?.phase === 'precondition' ? 'Precondition · ' : ''}${operationLabel(selectedStep)}`}
                                </span>
                            </div>
                            {selectedStep.type === 'message' && selectedStep.previewRouting && <p className="mt-2 rounded-lg border border-blue-100 bg-blue-50/60 px-3 py-2 text-xs leading-5 text-blue-900">
                                <strong>Scenario preview · SCP {selectedStep.previewRouting.leg === 'incoming' ? 'receives' : 'forwards'}</strong><br />
                                {selectedStep.previewRouting.source} → SCP → {selectedStep.previewRouting.target}
                            </p>}
                            {selectedStep.type === 'message' && selectedStep.source && selectedStep.target && (
                                <>
                                    <p className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-600 [overflow-wrap:anywhere]"><span>{displayNode(selectedMessageEndpoints?.[0] || selectedStep.source)} → {displayNode(selectedMessageEndpoints?.[1] || selectedStep.target)}</span>{selectedHttpInfo && <span>{selectedHttpInfo.kind === 'request' ? `HTTP request${selectedHttpInfo.method ? ` · ${selectedHttpInfo.method}` : ''}` : selectedHttpInfo.kind === 'response' ? `HTTP response${selectedHttpInfo.status ? ` · ${selectedHttpInfo.status}` : ' · status not decoded'}` : 'HTTP headers not fully decoded'}</span>}</p>
                                    <NasForwarding step={selectedStep} path={selectedNasPath} numbers={stepNumbers} onSelect={selectStep} />
                                </>
                            )}
                            {(comparisonShortcut || resultNotes.length > 0) && <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1">
                                {comparisonShortcut && <button ref={comparisonShortcutRef} type="button"
                                    onClick={() => openComparison('shortcut', comparisonShortcut)}
                                    className="inline-flex min-h-8 items-center rounded text-xs text-blue-700 hover:underline focus-visible:outline-blue-700">
                                    Compare branches
                                </button>}
                                {resultNotes.map(note => <button key={note.id} type="button" data-result-note={note.id}
                                    aria-label={`Read ${note.title}`} onClick={event => openDescription(note.id, event.currentTarget)}
                                    className="inline-flex min-h-8 min-w-0 items-center gap-1.5 rounded text-left text-xs text-blue-700 hover:underline focus-visible:outline-blue-700">
                                    <FileText className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                                    <span className="min-w-0 [overflow-wrap:anywhere]">{note.title}</span>
                                </button>)}
                            </div>}
                        </div>

                        <div ref={detailScrollRef} className="preview-detail-scroll min-h-0 flex-1 overflow-y-auto overflow-x-hidden custom-scrollbar p-6 space-y-8">
                            <StepDescriptions steps={sourceSteps} stepId={selectedStep.type === 'message' ? selectedStep.previewRouting?.originalStepId ?? selectedStep.id : selectedStep.id} onOpenNote={openDescription} />

                            <Suspense fallback={<p role="status" className="text-xs text-slate-600">Loading details…</p>}>
                            {selectedStep.type === 'generic' ? <OperationDetail step={selectedStep} steps={steps} onSelect={selectStep} onOpenSpec={openSpec} compactRecordedDetails={compactRecordedDetails} sourceDetail={explicitlySelectedStepId === selectedStep.id ? sourceOperationAccess : undefined} /> : <>
                            {/* Payload Section */}
                            <div className="space-y-3">
                                {!selectedStep.capture && <div className="flex items-center space-x-2 text-xs font-semibold text-slate-500 tracking-wide">
                                    <FileText className="w-3.5 h-3.5" />
                                    <span>Message parameters</span>
                                </div>}
                                <div className={selectedStep.capture ? 'min-w-0' : 'bg-white rounded-lg border border-slate-200 overflow-hidden'}>
                                    {selectedStep.capture ? <PreviewCaptureParameters key={readingIdentity(selectedStep)} continuityKey={readingIdentity(selectedStep)} publicCaseId={publicCaseId} step={selectedStep} fullDecode={fullDecode} onFullDecodeChange={setFullDecode} onOpenSpec={openSpec} documentationCollapsed compactRecordedDetails={compactRecordedDetails}
                                        fieldNotes={flowNotes(sourceSteps).filter(note => note.annotation.fieldPath && note.annotation.targetStepIds?.length === 1
                                            && sourceStepIdsForProjectedStep(selectedStep, sourceSteps).includes(note.annotation.targetStepIds[0]))}
                                        revealField={fieldReveal?.stepId === selectedStep.id ? fieldReveal : undefined}
                                        onOpenFieldNote={(note, trigger) => {
                                            openDescription(note.id, trigger);
                                            const key = descriptionBindingKey(note);
                                            if (key && flowNotes(sourceSteps).filter(item => descriptionBindingKey(item) === key).length > 1) {
                                                setDescriptionChoice({ bindingKey: key, partKey: '' });
                                                setFocusedNoteId(undefined);
                                                setActiveNoteId(undefined);
                                            }
                                        }} /> : (selectedStep.mandatoryIEs && selectedStep.mandatoryIEs.length > 0) || (selectedStep.optionalIEs && selectedStep.optionalIEs.length > 0) ? (
                                        <PreviewAuthoredFields step={selectedStep} identity={readingIdentity(selectedStep)} onOpenSpec={openSpec} />
                                    ) : (
                                        <div className="p-8 text-center">
                                            <div className="inline-flex items-center justify-center w-8 h-8 rounded-full bg-slate-50 mb-2">
                                                <Info className="w-4 h-4 text-slate-300" />
                                            </div>
                                            <p className="text-xs text-slate-400">No payload parameters defined.</p>
                                        </div>
                                    )}
                                </div>
                            </div>

                            {/* Documentation Section */}
                            {!selectedStep.capture && <MessageDocumentation message={selectedStep} onOpenSpec={openSpec} collapsed />}
                            </>}
                            </Suspense>
                        </div>
                    </>
                ) : (
                    <div className="flex-1 flex flex-col items-center justify-center text-slate-300 p-8 text-center">
                        <div className="w-16 h-16 rounded-full bg-slate-50 flex items-center justify-center mb-4">
                            <ArrowLeft className="w-6 h-6 text-slate-200" />
                        </div>
                        <p className="text-sm font-medium text-slate-500">Select a step</p>
                    </div>
                )}
            </div>
            </>}

            {/* PDF Panel Resizer and Panel */}
            {pdfPanel.isOpen && (
                <>
                    {/* Resizer Handle (PDF) */}
                    <div
                        className="callflow-preview-pdf-resizer w-1 shrink-0 bg-slate-200 hover:bg-blue-400 cursor-col-resize z-40 flex items-center justify-center group relative select-none"
                        style={{ touchAction: 'none', visibility: pdfExpanded ? 'hidden' : undefined }}
                        onPointerDown={(event) => startResizing(event, 'pdf')}
                        onLostPointerCapture={(event) => stopResizing(event.pointerId)}
                        role="separator"
                        aria-label="Resize specification PDF"
                        aria-orientation="vertical"
                        aria-valuemin={300}
                        aria-valuemax={rootRef.current ? Math.floor(maxSidePanelWidth(rootRef.current.clientWidth, detailsVisible && !compactSpecificationLayout ? MIN_DETAILS_PANEL_WIDTH : 0, detailsVisible && !compactSpecificationLayout ? 2 : 1, MIN_PDF_PANEL_WIDTH)) : 1000}
                        aria-valuenow={Math.round(effectivePdfPanelWidth)}
                        tabIndex={0}
                        onKeyDown={(event) => {
                            if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
                            event.preventDefault();
                            const rootWidth = rootRef.current?.clientWidth || 1280;
                            const detailsSpace = detailsVisible && !compactSpecificationLayout;
                            const maxWidth = maxSidePanelWidth(rootWidth, detailsSpace ? MIN_DETAILS_PANEL_WIDTH : 0, detailsSpace ? 2 : 1, MIN_PDF_PANEL_WIDTH);
                            setPdfPanelWidth(Math.max(MIN_PDF_PANEL_WIDTH, Math.min(maxWidth, effectivePdfPanelWidth + (event.key === 'ArrowLeft' ? 32 : -32))));
                        }}
                    >
                         <div className="absolute inset-y-0 -left-2 -right-2 z-50 cursor-col-resize" />
                         <div className="w-4 h-8 bg-white border border-slate-200 rounded-full shadow-sm flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity absolute pointer-events-none">
                             <GripVertical className="w-3 h-3 text-slate-400" />
                         </div>
                    </div>

                    {/* PDF Panel */}
                    {pdfExpanded && <div aria-hidden="true" className="shrink-0" style={{ width: effectivePdfPanelWidth }} />}
                    <div
                        ref={pdfPanelRef}
                        data-preview-pane="pdf"
                        data-expanded={pdfExpanded}
                        role="region"
                        aria-label={pdfExpanded ? 'Specification PDF full screen' : 'Specification PDF reading area'}
                        className="callflow-preview-pdf flex min-w-0 flex-col bg-white border-l border-slate-200 z-30 shrink-0 relative"
                        style={{ width: pdfExpanded ? undefined : effectivePdfPanelWidth }}
                    >
                        {/* PDF Header */}
                        <div className="preview-spec-header">
                            {(compactSpecificationLayout || (previewWidth > 0 && previewWidth <= 800)) && !pdfExpanded && <button
                                type="button"
                                onClick={() => {
                                    setDetailsVisible(true);
                                    setMobilePane('detail');
                                    closeSpec();
                                }}
                                className="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-1 text-xs font-medium text-slate-600 hover:bg-slate-200"
                                title="Back to message details"
                                aria-label="Back to message details"
                            ><ChevronLeft className="h-4 w-4" /></button>}
                            <button
                                ref={pdfExpandButtonRef}
                                type="button"
                                onClick={() => setPdfExpanded(value => !value)}
                                className="preview-spec-action"
                                aria-expanded={pdfExpanded}
                                aria-label={pdfExpanded ? 'Exit full screen' : 'Read specification PDF full screen'}
                                title={pdfExpanded ? 'Exit full screen · Esc' : 'Full screen'}
                            >{pdfExpanded ? <Minimize2 className="h-4 w-4" /> : <Maximize2 className="h-4 w-4" />}</button>
                            <span className="preview-spec-divider" aria-hidden="true" />
                            <button
                                type="button"
                                ref={pdfCloseButtonRef}
                                onClick={closeSpec}
                                className="preview-spec-action"
                                title="Close specification PDF"
                                aria-label="Close specification PDF"
                            >
                                <X className="w-4 h-4" />
                            </button>
                        </div>

                        {/* PDF Content (Iframe) */}
                        <div className="flex-1 min-h-0 bg-slate-100 relative">
                            <iframe
                                ref={pdfFrameRef}
                                src={pdfPanel.url}
                                className="absolute inset-0 w-full h-full border-none"
                                style={{ pointerEvents: activeResizer ? 'none' : undefined }}
                                title="Specification PDF reader"
                            />
                        </div>
                    </div>
                </>
            )}
        </div>
    );
});

export default PreviewMode;


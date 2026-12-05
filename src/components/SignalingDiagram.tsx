import { memo, useMemo, useRef, useState, useEffect, useCallback } from 'react';

import clsx from 'clsx';
import { CheckCircle2, ZoomIn, ZoomOut, RotateCcw } from 'lucide-react';
import { orderNodesForSwimlane, type NodeEdge } from '../utils/nodeLayout';
import { scrollBehaviorForMotion } from '../utils/motion';

export interface DiagramStep {
  id: string;
  focusId?: string;
  protocol: string;
  messageName: string;
  direction?: 'uplink' | 'downlink';
  source?: string;
  target?: string;
  from_role?: string;
  to_role?: string;
  styleVariant?: 'default' | 'success';
  summary?: string;
  stepNumber?: number;
  kind?: 'message' | 'action' | 'event';
}

interface SignalingDiagramProps {
  steps: DiagramStep[];
  focusedStepId?: string | null;
  onFocusChange?: (id: string | null) => void;
  useInstanceLanes?: boolean;
  className?: string;
  density?: 'default' | 'compact';
  wheelScrollTarget?: 'diagram' | 'panel';
  selectableSteps?: boolean;
  isStepSelected?: (step: DiagramStep, index: number) => boolean;
  onToggleStepSelect?: (step: DiagramStep, index: number) => void;
  highlightedStepIds?: Set<string>;
}

const BASE_COL_WIDTH = 200;
const BASE_HEADER_HEIGHT = 60;
const BASE_STEP_HEIGHT = 80;
const BASE_TOP_PADDING = 40;

const resolveNodes = (step: DiagramStep) => {
  let source = step.source || 'UE';
  let target = step.target || 'gNB';

  if (!step.source && !step.target) {
    if (step.direction === 'uplink') {
      if (step.protocol === 'NGAP') {
        source = 'gNB';
        target = 'AMF';
      } else {
        source = 'UE';
        target = 'gNB';
      }
    } else {
      if (step.protocol === 'NGAP') {
        source = 'AMF';
        target = 'gNB';
      } else {
        source = 'gNB';
        target = 'UE';
      }
    }
  }

  return { source, target };
};

const SignalingDiagram = memo(function SignalingDiagram({
  steps,
  focusedStepId,
  onFocusChange,
  useInstanceLanes,
  className,
  density = 'default',
  wheelScrollTarget = 'diagram',
  selectableSteps = false,
  isStepSelected,
  onToggleStepSelect,
  highlightedStepIds,
}: SignalingDiagramProps) {

  const [zoom, setZoom] = useState(1);
  const containerRef = useRef<HTMLDivElement>(null);
  const [viewport, setViewport] = useState({ top: 0, height: 800 });
  useEffect(() => {
    const element = containerRef.current;
    if (!element) return;
    let frame = 0;
    const measure = () => {
      frame = 0;
      if (!element.clientHeight) return;
      const top = Math.floor(element.scrollTop / 128) * 128;
      const height = element.clientHeight;
      setViewport(previous => previous.top === top && previous.height === height ? previous : { top, height });
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(measure); };
    measure();
    element.addEventListener('scroll', schedule, { passive: true });
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(schedule);
    observer?.observe(element);
    return () => { element.removeEventListener('scroll', schedule); observer?.disconnect(); cancelAnimationFrame(frame); };
  }, []);
  const messageSteps = useMemo(() => steps.filter(Boolean), [steps]);

  const activeNodes = useMemo(() => {
    const nodes = new Set<string>();
    const edges: NodeEdge[] = [];
    messageSteps.forEach((step) => {
      if (useInstanceLanes) {
        const source = step.from_role || step.source || 'UE';
        const target = step.to_role || step.target || 'gNB';
        nodes.add(source);
        nodes.add(target);
        edges.push([source, target]);
      } else {
        const { source, target } = resolveNodes(step);
        nodes.add(source);
        nodes.add(target);
        edges.push([source, target]);
      }
    });
    if (nodes.size === 0) {
      nodes.add('UE');
      nodes.add('gNB');
    }
    return orderNodesForSwimlane(Array.from(nodes), edges, { anchorBaseRoles: ['UE'] });
  }, [messageSteps, useInstanceLanes]);

  const baseMultiplier = density === 'compact' ? 0.8 : 1;
  const colBase = BASE_COL_WIDTH * baseMultiplier;
  const headerBase = BASE_HEADER_HEIGHT * (density === 'compact' ? 0.85 : 1);
  const stepBase = BASE_STEP_HEIGHT * (density === 'compact' ? 0.75 : 1);
  const topPaddingBase = BASE_TOP_PADDING * (density === 'compact' ? 0.8 : 1);

  const COL_WIDTH = colBase * zoom;
  const HEADER_HEIGHT = headerBase * zoom;
  const STEP_HEIGHT = stepBase * zoom;
  const TOP_PADDING = topPaddingBase * zoom;
  const visibleSteps = useMemo(() => {
    if (messageSteps.length <= 200) return messageSteps.map((step, index) => ({ step, index }));
    const start = Math.max(0, Math.floor((viewport.top - HEADER_HEIGHT - TOP_PADDING) / STEP_HEIGHT) - 8);
    const end = Math.min(messageSteps.length, Math.ceil((viewport.top + viewport.height) / STEP_HEIGHT) + 8);
    return messageSteps.slice(start, end).map((step, offset) => ({ step, index: start + offset }));
  }, [messageSteps, viewport, HEADER_HEIGHT, TOP_PADDING, STEP_HEIGHT]);

  const getNodeIndex = useCallback((nodeName: string | undefined) => {
    if (!nodeName) return -1;
    const idx = activeNodes.indexOf(nodeName);
    if (idx !== -1) return idx;
    if (nodeName.includes('gNB')) return activeNodes.findIndex((n) => n.includes('gNB'));
    if (nodeName.includes('AMF')) return activeNodes.findIndex((n) => n.includes('AMF'));
    if (nodeName.includes('UE')) return activeNodes.findIndex((n) => n.includes('UE'));
    return -1;
  }, [activeNodes]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const canScroll = (deltaY: number, deltaX: number) => {
      const maxTop = Math.max(0, container.scrollHeight - container.clientHeight);
      const maxLeft = Math.max(0, container.scrollWidth - container.clientWidth);
      if (Math.abs(deltaY) >= Math.abs(deltaX)) {
        if (maxTop <= 0) return false;
        const nextTop = container.scrollTop + deltaY;
        return nextTop >= 0 && nextTop <= maxTop;
      }
      if (maxLeft <= 0) return false;
      const nextLeft = container.scrollLeft + deltaX;
      return nextLeft >= 0 && nextLeft <= maxLeft;
    };

    const handleWheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        const delta = -e.deltaY * 0.002;
        setZoom((prev) => Math.min(Math.max(prev + delta, 0.5), 2));
        return;
      }
      if (wheelScrollTarget === 'panel') {
        // Prefer scrolling the diagram when it can actually scroll in the direction of the wheel.
        // Otherwise, forward the wheel delta to the parent scroll container so the sidebar remains usable.
        if (canScroll(e.deltaY, e.deltaX)) return;
        const parent = container.closest<HTMLElement>('[data-ai-preview-scroll="1"]');
        if (!parent) return;
        e.preventDefault();
        parent.scrollBy({ top: e.deltaY, left: e.deltaX, behavior: 'auto' });
      }
    };
    container.addEventListener('wheel', handleWheel, { passive: false });
    return () => container.removeEventListener('wheel', handleWheel);
  }, [wheelScrollTarget]);

  useEffect(() => {
    if (!focusedStepId) return;
    const container = containerRef.current;
    if (!container) return;
    const stepIndex = messageSteps.findIndex((step) => (step.focusId ?? step.id) === focusedStepId);
    if (stepIndex === -1) return;

    const step = messageSteps[stepIndex];
    const resolved = useInstanceLanes
      ? {
          source: step.from_role || step.source || 'UE',
          target: step.to_role || step.target || 'gNB',
        }
      : resolveNodes(step);
    const sourceIdx = getNodeIndex(resolved.source);
    const targetIdx = getNodeIndex(resolved.target);
    const x1 = sourceIdx >= 0 ? sourceIdx * COL_WIDTH + COL_WIDTH / 2 : null;
    const x2 = targetIdx >= 0 ? targetIdx * COL_WIDTH + COL_WIDTH / 2 : null;
    const lineLeft = x1 != null && x2 != null ? Math.min(x1, x2) : null;
    const lineRight = x1 != null && x2 != null ? Math.max(x1, x2) : null;

    const stepTop = HEADER_HEIGHT + TOP_PADDING + stepIndex * STEP_HEIGHT;
    const stepBottom = stepTop + STEP_HEIGHT;
    const marginY = 64;
    const marginX = 80;
    const viewportTop = container.scrollTop;
    const viewportBottom = viewportTop + container.clientHeight;
    const viewportLeft = container.scrollLeft;
    const viewportRight = viewportLeft + container.clientWidth;

    const shouldScrollY = stepTop < viewportTop + marginY || stepBottom > viewportBottom - marginY;
    const shouldScrollX =
      lineLeft != null &&
      lineRight != null &&
      (lineLeft < viewportLeft + marginX || lineRight > viewportRight - marginX);

    if (!shouldScrollX && !shouldScrollY) return;

    const targetTop = Math.max(0, stepTop - (container.clientHeight - STEP_HEIGHT) / 2);
    const clampedTop = Math.min(Math.max(0, targetTop), Math.max(0, container.scrollHeight - container.clientHeight));

    let clampedLeft = container.scrollLeft;
    if (lineLeft != null && lineRight != null) {
      const centerX = (lineLeft + lineRight) / 2;
      const targetLeft = Math.max(0, centerX - container.clientWidth / 2);
      clampedLeft = Math.min(
        Math.max(0, targetLeft),
        Math.max(0, container.scrollWidth - container.clientWidth),
      );
    }

    container.scrollTo({
      top: shouldScrollY ? clampedTop : container.scrollTop,
      left: shouldScrollX ? clampedLeft : container.scrollLeft,
      behavior: scrollBehaviorForMotion(),
    });
  }, [focusedStepId, messageSteps, useInstanceLanes, COL_WIDTH, HEADER_HEIGHT, TOP_PADDING, STEP_HEIGHT, getNodeIndex]);


  const handleFocus = (id: string) => {
    if (!onFocusChange) return;
    onFocusChange(focusedStepId === id ? null : id);
  };

  return (
    <div ref={containerRef} className={clsx('relative h-full w-full overflow-auto bg-slate-50/50', className)}>
      <div
        className="relative min-h-full bg-white/40 transition-all duration-200"
        style={{
          width: `${Math.max(activeNodes.length * COL_WIDTH, 800)}px`,
          height: `${Math.max(messageSteps.length * STEP_HEIGHT + TOP_PADDING + 100 * zoom, density === 'compact' ? 400 : 600)}px`,
        }}
      >
        <div className="absolute inset-0 pointer-events-none">
          {activeNodes.map((node, i) => (
            <div key={node} className="absolute top-0 bottom-0 flex justify-center" style={{ left: i * COL_WIDTH, width: COL_WIDTH }}>
              <div className="h-full w-px bg-slate-100" />
            </div>
          ))}
        </div>

        <div className="sticky top-0 z-10 border-b border-slate-200 bg-slate-50/90 backdrop-blur">
          {activeNodes.map((node, i) => (
            <div key={node} className="absolute flex justify-center" style={{ left: i * COL_WIDTH, width: COL_WIDTH }}>
              <div
                className="rounded-xl border-2 border-slate-100 bg-white px-4 py-2 text-xs font-bold uppercase tracking-wider text-slate-600 shadow"
                style={{ transform: `scale(${Math.max(0.75, zoom * (density === 'compact' ? 0.9 : 1))})` }}
              >
                {node}
              </div>
            </div>
          ))}
        </div>

        <div className="absolute left-0 right-0" style={{ top: HEADER_HEIGHT, paddingTop: TOP_PADDING }}>
          {visibleSteps.map(({ step, index }) => {
            const stepNumber = step.stepNumber ?? index + 1;
            const focusKey = step.focusId ?? step.id;
            const { source, target } = useInstanceLanes
              ? {
                  source: step.from_role || step.source || 'UE',
                  target: step.to_role || step.target || 'gNB',
                }
              : resolveNodes(step);
            const sourceIdx = getNodeIndex(source);
            const targetIdx = getNodeIndex(target);
            const y = index * STEP_HEIGHT;
            const isFocused = focusedStepId === focusKey;
            const selected = isStepSelected ? isStepSelected(step, index) : false;
            const highlighted = Boolean(highlightedStepIds?.has(focusKey));
            const isHighlighted = isFocused || selected || highlighted;
            const renderSelectionButton = (size: 'sm' | 'md' = 'md') => {
              if (!selectableSteps) return null;
              const dimension = size === 'sm' ? 'h-5 w-5 text-[10px]' : 'h-6 w-6 text-[11px]';
              return (
                <button
                  type="button"
                  aria-pressed={selected}
                  aria-label={`Select message #${stepNumber}: ${step.messageName}`}
                  onClick={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    onToggleStepSelect?.(step, index);
                  }}
                  className={clsx(
                    'pointer-events-auto inline-flex items-center justify-center rounded-full border font-bold transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/40',
                    dimension,
                    selected
                      ? 'border-blue-500 bg-blue-600 text-white shadow'
                      : 'border-slate-300 bg-white text-slate-400 hover:border-blue-400 hover:text-blue-600',
                  )}
                >
                  {selected ? '✓' : ''}
                </button>
              );
            };
            const safeId = `diagram-${step.id.replace(/[^a-zA-Z0-9_-]/g, '') || index}`;
            const markerId = `${safeId}-arrow`;
            const strokeColor = isFocused ? '#2563eb' : highlighted ? '#f97316' : '#94a3b8';
            const lineHeight = Math.max(40 * zoom, 28);
            const lineY = lineHeight / 2;
            const dashPattern = (step.kind ?? 'message') === 'message' ? undefined : `${4 * zoom} ${2 * zoom}`;
            if (step.styleVariant === 'success') {
              return (
                <div key={step.id} className="absolute w-full" style={{ top: y }}>
                  <div className="flex items-center justify-center gap-2">
                    {renderSelectionButton('md')}
                    <button
                      type="button"
                      onClick={() => handleFocus(focusKey)}
                      className={clsx(
                        'inline-flex items-center gap-2 rounded-[10px] border px-4 py-2 text-xs font-semibold shadow-sm transition-all',
                        isHighlighted
                          ? 'border-emerald-400 bg-emerald-50/90 text-emerald-700'
                          : 'border-emerald-200 bg-white/90 text-emerald-600 hover:border-emerald-300 hover:shadow-sm',
                      )}
                    >
                      <CheckCircle2 className="h-4 w-4" />
                      <span className="truncate">{step.messageName}</span>
                    </button>
                  </div>
                </div>
              );
            }
            if (sourceIdx === -1 || targetIdx === -1) {
              return (
                <div key={`${step.id}-fallback`} className="absolute w-full" style={{ top: y }}>
                  <div className="flex items-center justify-center gap-2">
                    {renderSelectionButton('md')}
                    <button
                      type="button"
                      onClick={() => handleFocus(focusKey)}
                      className={clsx(
                        'inline-flex items-center gap-2 rounded-full border px-3 py-1 text-xs font-medium shadow-sm transition-all',
                        isHighlighted
                          ? 'border-blue-400 bg-white text-blue-700'
                          : 'border-slate-200 bg-white/90 text-slate-600 hover:border-blue-300 hover:text-blue-600',
                      )}
                    >
                      <span className="text-[11px] font-bold text-slate-400">{stepNumber}.</span>
                      <span className="truncate">{step.messageName}</span>
                    </button>
                  </div>
                </div>
              );
            }
            const x1 = sourceIdx * COL_WIDTH + COL_WIDTH / 2;
            const x2 = targetIdx * COL_WIDTH + COL_WIDTH / 2;
            const width = Math.max(Math.abs(x2 - x1), 1);
            const left = Math.min(x1, x2);
            const isRight = x2 >= x1;
            return (
              <div key={step.id} className="absolute group" style={{ top: y, left, width, height: lineHeight }}>
                <button
                  type="button"
                  onClick={() => handleFocus(focusKey)}
                  className="absolute -inset-y-3 -inset-x-4 z-20 cursor-pointer rounded-md border-0 bg-transparent p-0 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/40"
                  aria-pressed={isFocused}
                  aria-label={`${stepNumber}. ${step.messageName}`}
                  title={`${stepNumber}. ${step.messageName || 'Message'}`}
                >
                  <span className="sr-only">{`Focus ${step.messageName}`}</span>
                </button>
                <svg className="absolute inset-0 h-full w-full overflow-visible pointer-events-none" aria-hidden="true">
                  <defs>
                    <marker
                      id={markerId}
                      markerWidth={12 * zoom}
                      markerHeight={12 * zoom}
                      refX={10 * zoom}
                      refY={6 * zoom}
                      orient="auto"
                      markerUnits="userSpaceOnUse"
                    >
                      <path
                        d={`M${2 * zoom},${2 * zoom} L${10 * zoom},${6 * zoom} L${2 * zoom},${10 * zoom} Z`}
                        fill={strokeColor}
                      />
                    </marker>
                  </defs>
                  <line
                    x1={isRight ? 0 : width}
                    y1={lineY}
                    x2={isRight ? width : 0}
                    y2={lineY}
                    stroke={strokeColor}
                    strokeWidth={isFocused ? 2 * zoom : 1.5 * zoom}
                    strokeDasharray={dashPattern}
                    markerEnd={`url(#${markerId})`}
                    className="transition-colors duration-300"
                  />
                </svg>
                <div className="absolute inset-x-0 mb-0.5 px-2 text-xs text-center pointer-events-none z-30" style={{ bottom: '50%' }}>
                  <div className="flex items-center justify-center gap-1 whitespace-nowrap">
                    <span className="pointer-events-auto shrink-0">{renderSelectionButton('sm')}</span>
                    <span
                      className={clsx('mr-1 shrink-0 font-bold', isHighlighted ? 'text-blue-600' : 'text-slate-400')}
                    >
                      {stepNumber}.
                    </span>
                    <span
                      className={clsx(
                        'min-w-0 max-w-full truncate font-semibold',
                        isHighlighted ? 'text-blue-700' : 'text-slate-600 group-hover:text-slate-800',
                      )}
                    >
                      {step.messageName || 'Message'}
                    </span>
                  </div>
                </div>
              </div>
            );
          })}
        </div>

        <div className="absolute top-4 right-6 z-20 flex flex-col gap-2 rounded-lg border border-slate-200 bg-white/90 p-1.5 backdrop-blur">
          <button onClick={() => setZoom((prev) => Math.min(prev + 0.1, 2))} className="rounded-md p-1.5 text-slate-600 hover:bg-slate-100" title="Zoom in">
            <ZoomIn className="h-4 w-4" />
          </button>
          <button onClick={() => setZoom((prev) => Math.max(prev - 0.1, 0.5))} className="rounded-md p-1.5 text-slate-600 hover:bg-slate-100" title="Zoom out">
            <ZoomOut className="h-4 w-4" />
          </button>
          <div className="my-0.5 h-px bg-slate-200" />
          <button onClick={() => setZoom(1)} className="rounded-md p-1.5 text-slate-600 hover:bg-slate-100" title="Reset view">
            <RotateCcw className="h-4 w-4" />
          </button>
        </div>
      </div>
     </div>
   );
});

export default SignalingDiagram;


import { useEffect, useRef, type CSSProperties, type PointerEvent } from 'react';
import clsx from 'clsx';
import { GripVertical } from 'lucide-react';

interface WorkspaceResizeHandleProps {
  label: string;
  controls: string;
  value: number;
  min: number;
  max: number;
  growsToward: 'left' | 'right';
  keyboardStep?: number;
  onResize: (width: number) => void;
  onReset?: () => void;
  onDraggingChange?: (dragging: boolean) => void;
  className?: string;
  style?: CSSProperties;
}

export default function WorkspaceResizeHandle({
  label, controls, value, min, max, growsToward, keyboardStep = 16, onResize, onReset, onDraggingChange, className, style,
}: WorkspaceResizeHandleProps) {
  const stopDrag = useRef<(() => void) | null>(null);
  const direction = growsToward === 'left' ? -1 : 1;
  const resize = (width: number) => onResize(Math.max(min, Math.min(max, width)));
  const latest = useRef({ resize, onDraggingChange });
  latest.current = { resize, onDraggingChange };
  useEffect(() => () => stopDrag.current?.(), []);

  const startDrag = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || stopDrag.current) return;
    event.preventDefault();
    const { currentTarget: handle, pointerId, clientX } = event;
    handle.focus({ preventScroll: true });
    handle.setPointerCapture?.(pointerId);
    const bodyStyle = document.body.style;
    const { cursor, userSelect } = bodyStyle;
    const listeners = new AbortController();
    const stop = () => {
      stopDrag.current = null;
      listeners.abort();
      if (handle.hasPointerCapture?.(pointerId)) handle.releasePointerCapture(pointerId);
      bodyStyle.cursor = cursor;
      bodyStyle.userSelect = userSelect;
      latest.current.onDraggingChange?.(false);
    };
    const finish = (pointer: globalThis.PointerEvent) => {
      if (pointer.pointerId === pointerId) stop();
    };
    stopDrag.current = stop;
    window.addEventListener('pointermove', pointer => {
      if (pointer.pointerId === pointerId) latest.current.resize(value + direction * (pointer.clientX - clientX));
    }, { signal: listeners.signal });
    window.addEventListener('pointerup', finish, { signal: listeners.signal });
    window.addEventListener('pointercancel', finish, { signal: listeners.signal });
    window.addEventListener('blur', stop, { signal: listeners.signal });
    handle.addEventListener('lostpointercapture', finish, { signal: listeners.signal });
    bodyStyle.cursor = 'col-resize';
    bodyStyle.userSelect = 'none';
    latest.current.onDraggingChange?.(true);
  };

  return <div
    className={clsx('workspace-resize-handle', className)}
    style={style}
    role="separator"
    aria-orientation="vertical"
    aria-label={label}
    aria-controls={controls}
    aria-valuemin={Math.round(min)}
    aria-valuemax={Math.round(max)}
    aria-valuenow={Math.round(Math.max(min, Math.min(max, value)))}
    aria-valuetext={`${Math.round(value)} pixels`}
    tabIndex={0}
    title={onReset ? 'Drag or use arrow keys to resize. Press Home or double-click to reset.' : 'Drag or use arrow keys to resize. Home and End set the limits.'}
    onPointerDown={startDrag}
    onDoubleClick={onReset}
    onKeyDown={event => {
      if (event.key === 'Home') {
        event.preventDefault();
        if (onReset) onReset();
        else resize(min);
      } else if (event.key === 'End') {
        event.preventDefault();
        resize(max);
      } else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        event.preventDefault();
        const step = event.altKey ? 4 : event.shiftKey ? 48 : keyboardStep;
        resize(value + direction * (event.key === 'ArrowRight' ? step : -step));
      }
    }}
  >
    <span className="workspace-resize-grip" aria-hidden="true"><GripVertical size={12} /></span>
  </div>;
}

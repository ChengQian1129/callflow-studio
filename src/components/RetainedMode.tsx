import { memo, useLayoutEffect, useRef, type CSSProperties, type ReactNode } from 'react';

/** Mount on first visit, then retain local state without rerendering hidden panels. */
const RetainedMode = memo(function RetainedMode({ active, children, name, id, direction = 'row', style }: {
  active: boolean; children: ReactNode; name: string; id?: string; direction?: 'row' | 'column'; style?: CSSProperties;
}) {
  const lastContent = useRef<ReactNode>(null);
  const visited = useRef(false);
  const scrollPositions = useRef(new Map<HTMLElement, { top: number; left: number }>());
  const restoring = useRef(false);
  useLayoutEffect(() => {
    if (!active) return;
    restoring.current = true;
    const restore = () => scrollPositions.current.forEach((position, element) => {
      if (element.isConnected) {
        element.scrollTop = position.top;
        element.scrollLeft = position.left;
      } else {
        scrollPositions.current.delete(element);
      }
    });
    restore();
    // Virtual lists remeasure after becoming visible; restore again after that layout.
    const frame = requestAnimationFrame(() => {
      restore();
      restoring.current = false;
    });
    return () => { cancelAnimationFrame(frame); restoring.current = false; };
  }, [active]);
  if (active) {
    visited.current = true;
    lastContent.current = children;
  }
  if (!visited.current) return null;
  return <div id={id} data-workspace-mode={name} hidden={!active} style={active ? style : undefined}
    onScrollCapture={event => {
      if (!active || restoring.current) return;
      const element = event.target;
      if (element instanceof HTMLElement) scrollPositions.current.set(element, { top: element.scrollTop, left: element.scrollLeft });
    }}
    className={active ? `flex h-full min-h-0 min-w-0 flex-1 overflow-hidden${direction === 'column' ? ' flex-col' : ''}` : 'hidden'}>
    {lastContent.current}
  </div>;
}, (previous, next) => !previous.active && !next.active);

export default RetainedMode;

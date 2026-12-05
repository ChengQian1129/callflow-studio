import { useLayoutEffect, useRef, type RefObject } from 'react';

type Position = { id: string; identity: string; top: number; left: number };
const rowSelector = '[data-preview-step-id], [data-preview-group-anchor]';
const motionSelector = `${rowSelector}, [data-preview-lane-motion]`;
const rowId = (element: HTMLElement) => element.dataset.previewStepId ?? element.dataset.previewGroupAnchor;
const position = (element: HTMLElement): Position => {
  const rect = element.getBoundingClientRect();
    return { id: rowId(element) ?? element.dataset.previewLaneMotion ?? '', identity: element.dataset.previewIdentity ?? rowId(element) ?? element.dataset.previewLaneMotion ?? '',
    top: rect.top, left: rect.left };
};

/** One local transition per scenario change. No extra presentation UI or cloned rows. */
export function usePreviewTransition(container: RefObject<HTMLDivElement>, revision: string) {
  const pending = useRef<{ rows: Position[]; anchor?: Position; lane?: { name: string; left: number }; relatedSteps?: ReadonlyMap<string, string> } | null>(null);
  const animations = useRef<Animation[]>([]);
  const skipReveal = useRef(false);
  const prepare = (selectedId: string | null, relatedSteps?: ReadonlyMap<string, string>) => {
    animations.current.forEach(animation => animation.cancel());
    animations.current = [];
    const viewport = container.current;
    if (!viewport) return;
    const bounds = viewport.getBoundingClientRect();
    const rows = Array.from(viewport.querySelectorAll<HTMLElement>(motionSelector))
      .filter(row => { const r = row.getBoundingClientRect(); return r.bottom >= bounds.top + 60 && r.top <= bounds.bottom; })
      .map(position);
    const lanes = Array.from(viewport.querySelectorAll<HTMLElement>('[data-preview-lane]'))
      .filter(lane => { const r = lane.getBoundingClientRect(); return r.left >= bounds.left && r.right <= bounds.right; });
    const lane = lanes.sort((a, b) => Math.abs(a.getBoundingClientRect().left - bounds.left - bounds.width / 2)
      - Math.abs(b.getBoundingClientRect().left - bounds.left - bounds.width / 2))[0];
    const messages = rows.filter(row => !row.id.startsWith('line:') && !row.id.startsWith('header:'));
    pending.current = { rows, relatedSteps, anchor: messages.find(row => row.id === selectedId) ?? messages[Math.floor(messages.length / 2)],
      lane: lane ? { name: lane.dataset.previewLane!, left: lane.getBoundingClientRect().left } : undefined };
  };

  useLayoutEffect(() => {
    const snapshot = pending.current;
    const viewport = container.current;
    if (!snapshot || !viewport) return;
    pending.current = null;
    skipReveal.current = true;
    const rows = Array.from(viewport.querySelectorAll<HTMLElement>(rowSelector));
    const findRow = (old: Position) => rows.find(row => rowId(row) === (snapshot.relatedSteps?.get(old.id) ?? old.id))
      ?? rows.find(row => row.dataset.previewIdentity === old.identity);
    const anchor = snapshot.anchor && (findRow(snapshot.anchor) ? snapshot.anchor
      : snapshot.rows.filter(row => !row.id.startsWith('line:') && !row.id.startsWith('header:'))
        .sort((a, b) => Math.abs(a.top - snapshot.anchor!.top) - Math.abs(b.top - snapshot.anchor!.top))
        .find(old => findRow(old)));
    const nextAnchor = anchor && findRow(anchor);
    if (nextAnchor && anchor) viewport.scrollTop += nextAnchor.getBoundingClientRect().top - anchor.top;
    const lane = Array.from(viewport.querySelectorAll<HTMLElement>('[data-preview-lane]'))
      .find(element => element.dataset.previewLane === snapshot.lane?.name);
    if (lane && snapshot.lane) viewport.scrollLeft += lane.getBoundingClientRect().left - snapshot.lane.left;
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
    const bounds = viewport.getBoundingClientRect();
    const visible = Array.from(viewport.querySelectorAll<HTMLElement>(motionSelector))
      .filter(row => { const r = row.getBoundingClientRect(); return r.bottom >= bounds.top + 60 && r.top <= bounds.bottom; });
    for (const row of visible) {
      if (typeof row.animate !== 'function') continue;
      const after = position(row);
      const before = snapshot.rows.find(old => (snapshot.relatedSteps?.get(old.id) ?? old.id) === after.id)
        ?? snapshot.rows.find(old => old.identity === after.identity);
      const dx = before ? before.left - after.left : 0;
      const dy = before ? before.top - after.top : 6;
      // Resizing an existing message is not new content: keep its text readable.
      if (before && Math.abs(dx) < 1 && Math.abs(dy) < 1) continue;
      const large = Math.abs(dy) > bounds.height / 2 || Math.abs(dx) > bounds.width / 2;
      animations.current.push(row.animate([
        { transform: `translate(${large ? 0 : dx}px, ${large ? 0 : dy}px)`, opacity: before && !large ? 1 : 0 },
        { transform: 'translate(0, 0)', opacity: 1 },
      ], { duration: large ? 140 : 280, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' }));
    }
  }, [container, revision]);

  useLayoutEffect(() => () => { animations.current.forEach(animation => animation.cancel()); }, []);
  return { prepare, skipReveal };
}

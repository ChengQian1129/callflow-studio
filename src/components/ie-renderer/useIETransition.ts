import { useLayoutEffect, useRef, type RefObject } from 'react';
import type { IENode } from '../../types/ie';

type Row = { id: string; top: number };

/** Keep the reader's place; reveal only changed data, never the entire tree. */
export function useIETransition(root: RefObject<HTMLDivElement>, data: IENode[], enabled: boolean) {
  const previous = useRef<{ signatures: Map<string, string>; visible: Row[] }>();
  const animations = useRef<Animation[]>([]);

  useLayoutEffect(() => {
    const element = root.current;
    if (!element || !enabled) return;
    const signatures = new Map<string, string>();
    const visit = (nodes: IENode[], parents: string[]) => nodes.forEach(node => {
      signatures.set(node.id, JSON.stringify([parents, node.type, node.label,
        node.type === 'leaf' ? [node.value, node.displayValue] : null]));
      if (node.type === 'container') visit(node.children, [...parents, node.id]);
    });
    visit(data, []);
    const viewport = element.closest<HTMLElement>('.preview-detail-scroll');
    const rows = () => Array.from(element.querySelectorAll<HTMLElement>('[data-ie-node-id]'));
    const visible = (row: HTMLElement) => {
      const rect = row.getBoundingClientRect();
      const bounds = viewport?.getBoundingClientRect();
      return rect.height > 0 && rect.bottom > (bounds?.top ?? 0)
        && rect.top < (bounds?.bottom ?? window.innerHeight);
    };
    const before = previous.current;
    const previousIds = before ? [...before.signatures.keys()] : [];
    const changed = before && (before.signatures.size !== signatures.size
      || [...signatures].some(([id, value], index) => before.signatures.get(id) !== value
        || previousIds[index] !== id));
    if (changed) {
      animations.current.forEach(animation => animation.cancel());
      animations.current = [];
      const currentRows = rows();
      // The first surviving visible field also handles removal of the field being read.
      const anchor = before.visible.find(old => currentRows.some(row => row.dataset.ieNodeId === old.id));
      const target = anchor && currentRows.find(row => row.dataset.ieNodeId === anchor.id);
      if (viewport && target && anchor) viewport.scrollTop += target.getBoundingClientRect().top - anchor.top;
      if (before.signatures.size && !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
        for (const row of currentRows) {
          const id = row.dataset.ieNodeId!;
          if (before.signatures.get(id) === signatures.get(id) || !visible(row) || !row.animate) continue;
          animations.current.push(row.animate([{ opacity: 0.4 }, { opacity: 1 }],
            { duration: 180, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' }));
        }
      }
    }
    const remember = () => {
      previous.current = { signatures, visible: rows().filter(visible).map(row => ({
        id: row.dataset.ieNodeId!, top: row.getBoundingClientRect().top,
      })) };
    };
    remember();
    viewport?.addEventListener('scroll', remember, { passive: true });
    return () => viewport?.removeEventListener('scroll', remember);
  });

  useLayoutEffect(() => () => animations.current.forEach(animation => animation.cancel()), []);
}

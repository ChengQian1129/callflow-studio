import { useEffect, useRef, useState, type RefObject } from 'react';

let trapSequence = 0;
const activeTrapStack: number[] = [];

const pushTrap = (id: number) => {
  activeTrapStack.push(id);
};

const popTrap = (id: number) => {
  const idx = activeTrapStack.lastIndexOf(id);
  if (idx >= 0) activeTrapStack.splice(idx, 1);
};

const isTopTrap = (id: number) => activeTrapStack.length > 0 && activeTrapStack[activeTrapStack.length - 1] === id;

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'area[href]',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  'button:not([disabled])',
  'iframe',
  'object',
  'embed',
  '[contenteditable="true"]',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

const isVisible = (element: HTMLElement) => Boolean(element.offsetWidth || element.offsetHeight || element.getClientRects().length);

const getFocusable = (root: HTMLElement) =>
  Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (element) => isVisible(element) && !element.hasAttribute('disabled') && element.getAttribute('aria-hidden') !== 'true',
  );

export function useFocusTrap<T extends HTMLElement = HTMLElement>(isOpen: boolean, onEscape?: () => void): RefObject<T> {
  const containerRef = useRef<T | null>(null);
  const onEscapeRef = useRef<typeof onEscape>(onEscape);
  const [trapId] = useState(() => {
    trapSequence += 1;
    return trapSequence;
  });

  useEffect(() => {
    onEscapeRef.current = onEscape;
  }, [onEscape]);

  useEffect(() => {
    if (!isOpen) return;
    if (typeof document === 'undefined') return;
    if (typeof window === 'undefined') return;

    const container = containerRef.current;
    if (!container) return;
    pushTrap(trapId);

    const previousActive = document.activeElement as HTMLElement | null;

    const focusFirst = () => {
      const active = document.activeElement as HTMLElement | null;
      if (active && container.contains(active)) return;
      const focusables = getFocusable(container);
      const target = focusables[0] ?? container;
      target.focus?.({ preventScroll: true });
    };

    const timer = window.setTimeout(() => {
      if (isTopTrap(trapId)) focusFirst();
    }, 0);

    const onKeyDown = (event: KeyboardEvent) => {
      if (!isTopTrap(trapId)) return;
      const escapeHandler = onEscapeRef.current;
      if (event.key === 'Escape' && escapeHandler) {
        event.preventDefault();
        event.stopPropagation();
        escapeHandler();
        return;
      }
      if (event.key !== 'Tab') return;

      const focusables = getFocusable(container);
      if (focusables.length === 0) {
        event.preventDefault();
        container.focus?.({ preventScroll: true });
        return;
      }

      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement as HTMLElement | null;

      if (event.shiftKey) {
        if (!active || active === first || !container.contains(active)) {
          event.preventDefault();
          last.focus?.({ preventScroll: true });
        }
        return;
      }

      if (!active || active === last || !container.contains(active)) {
        event.preventDefault();
        first.focus?.({ preventScroll: true });
      }
    };

    document.addEventListener('keydown', onKeyDown);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('keydown', onKeyDown);
      previousActive?.focus?.({ preventScroll: true });
      popTrap(trapId);
    };
  }, [isOpen, trapId]);

  return containerRef;
}

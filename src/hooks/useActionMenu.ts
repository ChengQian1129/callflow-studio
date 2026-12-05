import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { useTransitionPresence } from './useTransitionPresence';

const itemSelector = '[role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"]';

export function useActionMenu() {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const { present, ref: menu, state } = useTransitionPresence(open);
  const menuId = useId();
  const openingFocus = useRef<'first' | 'last' | null>(null);
  const items = useCallback(() => Array.from(menu.current?.querySelectorAll<HTMLButtonElement>(itemSelector) ?? [])
    .filter(item => !item.disabled && item.getAttribute('aria-disabled') !== 'true'), []);
  const focusEdge = useCallback((edge: 'first' | 'last') => {
    const available = items();
    (available[edge === 'last' ? available.length - 1 : 0] ?? menu.current)?.focus();
  }, [items]);
  const close = useCallback((restoreFocus = true) => {
    if (restoreFocus) trigger.current?.focus({ preventScroll: true });
    setOpen(false);
  }, []);
  const reveal = (focus: 'first' | 'last' | null) => {
    if (open && focus) focusEdge(focus);
    else {
      openingFocus.current = focus;
      setOpen(true);
    }
  };

  useEffect(() => {
    if (!open) return;
    const onOutsidePointer = (event: PointerEvent) => {
      if (!(event.target instanceof Node)) return;
      if (!trigger.current?.contains(event.target) && !menu.current?.contains(event.target)) setOpen(false);
    };
    const frame = window.requestAnimationFrame(() => {
      if (openingFocus.current) focusEdge(openingFocus.current);
    });
    document.addEventListener('pointerdown', onOutsidePointer);
    return () => {
      window.cancelAnimationFrame(frame);
      document.removeEventListener('pointerdown', onOutsidePointer);
    };
  }, [open, focusEdge]);

  const dismissFromKeyboard = (event: KeyboardEvent) => {
    if (event.key !== 'Escape' || !open) return false;
    event.preventDefault();
    event.stopPropagation();
    close();
    return true;
  };

  return {
    open, present, close,
    openOnHover: () => reveal(null),
    triggerProps: {
      ref: trigger,
      'aria-haspopup': 'menu' as const,
      'aria-expanded': open,
      'aria-controls': open ? menuId : undefined,
      onClick: () => open && openingFocus.current ? close() : reveal('first'),
      onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => {
        if (dismissFromKeyboard(event)) return;
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault();
          event.stopPropagation();
          reveal(event.key === 'ArrowUp' ? 'last' : 'first');
        }
        if (event.key === 'Tab' && open) close(false);
      },
    },
    menuProps: {
      ref: menu,
      id: menuId,
      role: 'menu',
      'data-state': state,
      'aria-hidden': !open || undefined,
      tabIndex: -1,
      'aria-orientation': 'vertical' as const,
      onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => {
        if (dismissFromKeyboard(event)) return;
        if (event.key === 'Tab') { close(); return; }
        if (event.key === 'Home' || event.key === 'End') {
          event.preventDefault();
          event.stopPropagation();
          focusEdge(event.key === 'End' ? 'last' : 'first');
        } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault();
          event.stopPropagation();
          const available = items();
          const current = available.findIndex(item => item === document.activeElement);
          const delta = event.key === 'ArrowDown' ? 1 : -1;
          if (current < 0) focusEdge(delta === 1 ? 'first' : 'last');
          else available[(current + delta + available.length) % available.length]?.focus();
        }
      },
    },
  };
}

import { measureElement, observeElementOffset, observeElementRect, type Virtualizer } from '@tanstack/react-virtual';

// display:none reports zero sizes and offsets. Those are not measurements of
// the retained list, and would destroy its row cache and scroll anchor.
export function observeVisibleRect<T extends Element>(instance: Virtualizer<T, any>, callback: (rect: { width: number; height: number }) => void) {
  return observeElementRect(instance, rect => {
    if (!instance.scrollElement?.closest('[hidden]') && rect.height > 0 && rect.width > 0) callback(rect);
  });
}

export function observeVisibleOffset<T extends Element>(instance: Virtualizer<T, any>, callback: (offset: number, scrolling: boolean) => void) {
  return observeElementOffset(instance, (offset, scrolling) => {
    const element = instance.scrollElement;
    if (element && !element.closest('[hidden]') && element.getClientRects().length > 0) callback(offset, scrolling);
  });
}

export function measureVisibleRow<T extends Element>(element: T, entry: ResizeObserverEntry | undefined, instance: Virtualizer<any, T>) {
  if (!element.closest('[hidden]')) {
    const size = measureElement(element, entry, instance);
    if (size > 0) return size;
  }
  // Responsive CSS can hide an ancestor without adding the hidden attribute.
  // A zero measurement is not a new row height and must not trigger a resize loop.
  const index = instance.indexFromElement(element);
  return instance.itemSizeCache.get(instance.options.getItemKey(index)) ?? instance.options.estimateSize(index);
}

export const retainedVirtualizerOptions = {
  observeElementRect: observeVisibleRect,
  observeElementOffset: observeVisibleOffset,
  measureElement: measureVisibleRow,
};

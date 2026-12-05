import { useLayoutEffect, useRef, useState } from 'react';

/** Keep a closing surface mounted only while its own CSS transition runs. */
export function useTransitionPresence(open: boolean, onExited?: () => void) {
  const [retained, setRetained] = useState(open);
  const ref = useRef<HTMLDivElement>(null);
  const exitCallback = useRef(onExited);
  exitCallback.current = onExited;
  const present = open || retained;

  useLayoutEffect(() => {
    const element = ref.current;
    if (element) element.inert = !open;
    if (open) {
      setRetained(true);
      return;
    }
    if (!retained) return;

    let current = true;
    const finish = () => {
      if (!current) return;
      setRetained(false);
      exitCallback.current?.();
    };
    const animations = element?.getAnimations?.().filter(animation =>
      animation.playState === 'running' || animation.pending,
    ) ?? [];
    if (animations.length) void Promise.allSettled(animations.map(animation => animation.finished)).then(finish);
    else finish();
    return () => { current = false; };
  }, [open, retained]);

  return { present, ref, state: open ? 'open' as const : 'closed' as const };
}

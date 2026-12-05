/** Explicit instant scrolling also overrides the global CSS smooth behavior. */
export function scrollBehaviorForMotion(smooth = true): ScrollBehavior {
  const reduced = typeof window !== 'undefined'
    && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  return smooth && !reduced ? 'smooth' : 'instant';
}

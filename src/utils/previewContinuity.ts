import type { TestStep } from '../types/ie';

/** Reveal the full pair when it fits; otherwise keep its receiving lane readable. */
export function revealLaneInterval({ source, target, sourceHalfWidth, targetHalfWidth,
  viewportWidth, contentWidth, currentLeft, caption, route }: {
  source: number; target: number; sourceHalfWidth: number; targetHalfWidth: number;
  viewportWidth: number; contentWidth: number; currentLeft: number;
  caption?: { left: number; right: number };
  route?: { left: number; right: number };
}): { left: number; fits: boolean } {
  const padding = 20;
  const clamp = (left: number) => Math.max(0, Math.min(left, Math.max(0, contentWidth - viewportWidth)));
  const left = Math.min(source - sourceHalfWidth, target - targetHalfWidth);
  const right = Math.max(source + sourceHalfWidth, target + targetHalfWidth);
  const fits = right - left <= viewportWidth - 2 * padding;
  let revealLeft = fits ? left : target - targetHalfWidth;
  let revealRight = fits ? right : target + targetHalfWidth;
  // Intermediate payload hops may lie outside the end-to-end interval.
  if (route && Math.max(revealRight, route.right) - Math.min(revealLeft, route.left) <= viewportWidth - 2 * padding) {
    revealLeft = Math.min(revealLeft, route.left);
    revealRight = Math.max(revealRight, route.right);
  }
  // The caption stays anchored to the actual arrow. Include it in the scroll
  // interval when possible without sacrificing the endpoint priority.
  if (caption && Math.max(revealRight, caption.right) - Math.min(revealLeft, caption.left) <= viewportWidth - 2 * padding) {
    revealLeft = Math.min(revealLeft, caption.left);
    revealRight = Math.max(revealRight, caption.right);
  }
  const minimum = revealRight + padding - viewportWidth;
  const maximum = revealLeft - padding;
  return { left: clamp(Math.max(minimum, Math.min(currentLeft, maximum))), fits };
}

/** Prefer the same interaction; otherwise the closest surviving chronological neighbour. */
export function retainStepSelection(previous: TestStep[], next: TestStep[], selectedId: string | null): string | null {
  const match = (old: TestStep) => next.find(step => step.id === old.id)
    ?? next.find(step => step.type === 'message' && old.type === 'message' && (
      (old.capture && step.capture?.captureId === old.capture.captureId
        && step.capture.messageIds.some(id => old.capture!.messageIds.includes(id)))
      || (step.previewRouting?.originalStepId ?? step.id) === (old.previewRouting?.originalStepId ?? old.id)
    ));
  const index = previous.findIndex(step => step.id === selectedId);
  if (index < 0) return next[0]?.id ?? null;
  const same = match(previous[index]);
  if (same) return same.id;
  for (let distance = 1; distance < previous.length; distance++) {
    // Prefer the next event at equal distance, preserving forward reading.
    for (const candidate of [previous[index + distance], previous[index - distance]]) {
      const survivor = candidate && match(candidate);
      if (survivor) return survivor.id;
    }
  }
  return next[0]?.id ?? null;
}

/** Presentation IDs may change; packet identity and business identity do not. */
export function previewIdentity(step: TestStep): string {
  if (step.type !== 'message') return step.id;
  return step.capture ? `${step.capture.captureId}:${step.capture.messageIds[0]}`
    : step.previewRouting?.originalStepId ?? step.id;
}

/** Include a proven logical NAS route when revealing its physical carrier. */
export function readingSelectionEndpoints(physical: readonly [string, string], logicalPath?: readonly string[]): [string, string] {
  return logicalPath?.length === 3 ? [logicalPath[0], logicalPath[2]] : [physical[0], physical[1]];
}

/** Reveal the payload's end-to-end pair, using the same receiver priority as signaling. */
export function payloadSelectionEndpoints(path?: readonly string[]): [string, string] | undefined {
  return path && path.length > 1 ? [path[0], path[path.length - 1]] : undefined;
}

/** Keep a narrow payload caption beside its receiver instead of centering it over an off-screen route. */
export function payloadCaptionPosition(pathIndices: readonly number[], centers: readonly number[],
  canvasWidth: number, viewportWidth: number, labelWidth: number): { left: number; transform: string } {
  const route = pathIndices.map(index => centers[index]).filter(center => center != null);
  const first = Math.min(...route), last = Math.max(...route);
  const receiver = route[route.length - 1];
  let center = route.length ? (first + last) / 2 : canvasWidth / 2;
  if (viewportWidth <= 640 && route.length > 1) {
    center = receiver === first ? receiver + labelWidth / 2 + 12
      : receiver === last ? receiver - labelWidth / 2 - 12 : receiver;
  }
  return { left: Math.max(8, Math.min(center - labelWidth / 2, canvasWidth - labelWidth - 8)), transform: 'none' };
}

/** Keep surviving lanes in place; insert new lanes beside their proposed neighbours. */
export function retainLaneOrder(previous: string[], proposed: string[]): string[] {
  const result = previous.filter(lane => proposed.includes(lane));
  for (let i = 0; i < proposed.length; i++) {
    const lane = proposed[i];
    if (result.includes(lane)) continue;
    const next = proposed.slice(i + 1).find(candidate => result.includes(candidate));
    if (next) result.splice(result.indexOf(next), 0, lane);
    else result.push(lane);
  }
  return result;
}

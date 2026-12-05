/** Shared with the established range study; screen-space decoration only. */
export type DescriptionRangeRect = { x: number; y: number; width: number; height: number };
export type DescriptionRangeRail = { id: string; rail: DescriptionRangeRect };

export const descriptionRangeRail = (range: DescriptionRangeRect, x: number): DescriptionRangeRect => ({
  x, y: range.y + 8, width: 4, height: Math.max(0, range.height - 16),
});

/** Leave other ranges' rails uninterrupted when an end cap passes them. */
export function descriptionRangeSegments(id: string, rails: readonly DescriptionRangeRail[], y: number, left: number, right: number): DescriptionRangeRect[] {
  const blocked = rails.filter(other => other.id !== id).map(other => other.rail)
    .filter(other => y >= other.y - 3 && y <= other.y + other.height + 3 && other.x + other.width > left && other.x < right)
    .map(other => ({ start: other.x - 3, end: other.x + other.width + 3 })).sort((a, b) => a.start - b.start);
  const boxes: DescriptionRangeRect[] = []; let cursor = left;
  for (const block of [...blocked, { start: right, end: right }]) {
    const end = Math.min(right, block.start);
    if (end > cursor) boxes.push({ x: cursor, y: y - .5, width: end - cursor, height: 1 });
    cursor = Math.max(cursor, block.end);
  }
  return boxes;
}

/** The original study's fine curved joins from the rail to both frame edges. */
export function descriptionRangeCaps(frame: DescriptionRangeRect & { id: string }, rail: DescriptionRangeRect, rails: readonly DescriptionRangeRail[]) {
  const x = rail.x + rail.width / 2, paths: string[] = [], boxes: DescriptionRangeRect[] = [];
  if (rail.height < 4) return { paths, boxes };
  for (const bottom of [false, true]) {
    const y = bottom ? frame.y + frame.height - .5 : frame.y + .5;
    const join = bottom ? rail.y + rail.height - 2 : rail.y + 2, bend = bottom ? y - 4 : y + 4;
    paths.push(`M ${x} ${join} V ${bend} Q ${x} ${y} ${x + 4} ${y}`);
    boxes.push({ x: x - .5, y: Math.min(y, join) - .5, width: 5, height: Math.abs(join - y) + 1 });
    const segments = descriptionRangeSegments(frame.id, rails, y, x + 4, frame.x);
    paths.push(...segments.map(b => `M ${b.x} ${y} H ${b.x + b.width}`)); boxes.push(...segments);
  }
  return { paths, boxes };
}

/** Keep the established rail and joins inside the native overlay's own bounds. */
export function descriptionRangeGeometry(bounds: DescriptionRangeRect) {
  const rail = descriptionRangeRail(bounds, bounds.x);
  const frame = { ...bounds, x: bounds.x + 8, width: Math.max(0, bounds.width - 8) };
  const right = bounds.x + bounds.width - .5, top = bounds.y + .5, bottom = bounds.y + bounds.height - .5;
  const perimeter = `M ${frame.x} ${top} H ${right - 2.5} Q ${right} ${top} ${right} ${top + 2.5} V ${bottom - 2.5} Q ${right} ${bottom} ${right - 2.5} ${bottom} H ${frame.x}`;
  return { frame, rail, perimeter };
}

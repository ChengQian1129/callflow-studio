/** Stable content geometry. Neither selection nor the mounted virtual window is an input. */
export type PreviewTextMeasure = (text: string, font: string) => number;
export type PreviewLayoutInput = {
  id: string;
  kind: 'message' | 'operation' | 'payload' | 'description' | 'message-group';
  source: string;
  target: string;
  title: string;
  annotation?: string;
  annotationKind?: 'nas' | 'http' | 'carrier';
  route?: readonly string[];
  beforeHeight?: number;
  descriptionLeadHeight?: number;
  groupedStepIds?: readonly string[];
  afterHeight?: number;
  messageNoteKey?: string;
};
export const MESSAGE_NOTE_HEIGHT = 26;
export type WrappedPreviewText = { lines: string[]; truncated: boolean };

/** Browser fonts are measured once per string/font. Tests/SSR use an injectable metric. */
export function createPreviewTextMeasure(): PreviewTextMeasure {
  const context = typeof document !== 'undefined' && typeof CanvasRenderingContext2D !== 'undefined'
    ? document.createElement('canvas').getContext('2d') : null;
  const cache = new Map<string, number>();
  return (text, font) => {
    const key = `${font}\n${text}`;
    const cached = cache.get(key);
    if (cached != null) return cached;
    if (context) context.font = font;
    const size = Number.parseFloat(font.match(/([\d.]+)px/)?.[1] ?? '13');
    const width = Math.ceil((context ? context.measureText(text).width
      : Array.from(text).reduce((sum, char) => sum + (/\s/.test(char) ? .28 : /[ilI.,:;!|]/.test(char) ? .28 : /[MW@]/.test(char) ? .85 : .56) * size, 0)) * 4) / 4;
    if (cache.size >= 4096) cache.clear();
    cache.set(key, width);
    return width;
  };
}

/** Same break opportunities for protocol names and annotations; emergency breaks retain every character. */
export function wrapPreviewText(text: string, width: number, font: string, measure: PreviewTextMeasure,
  maximumLines: number): WrappedPreviewText {
  const chars = Array.from(text);
  const lines: string[] = [];
  let start = 0;
  while (start < chars.length && lines.length < maximumLines) {
    let low = 0, high = chars.length - start;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (measure(chars.slice(start, start + middle).join(''), font) <= width) low = middle;
      else high = middle - 1;
    }
    let count = Math.max(1, low);
    if (start + count < chars.length && lines.length < maximumLines - 1) {
      for (let index = count; index >= Math.max(1, count * .35); index--) {
        const previous = chars[start + index - 1], next = chars[start + index];
        if (/[\s_\-/·:]/.test(previous) || /[a-z0-9]/.test(previous) && /[A-Z]/.test(next)) {
          count = index;
          break;
        }
      }
    }
    let line = chars.slice(start, start + count).join('');
    start += count;
    if (lines.length === maximumLines - 1 && start < chars.length) {
      while (line && measure(`${line}…`, font) > width) line = Array.from(line).slice(0, -1).join('');
      line = `${line}…`;
    }
    lines.push(line);
  }
  return { lines: lines.length ? lines : [''], truncated: start < chars.length };
}

/** Use empty row space before asking the topology for a wider span. */
export function placePreviewLabel(midpoint: number, naturalWidth: number, canvasWidth: number, scale = 1) {
  const padding = 8;
  const shift = Math.max(24, 36 * scale);
  const capacity = Math.max(1, Math.min(canvasWidth - 2 * padding,
    2 * (Math.min(midpoint, canvasWidth - midpoint) - padding + shift)));
  const width = Math.max(1, Math.min(naturalWidth, Math.max(280, 340 * scale), capacity));
  const left = Math.max(padding, Math.min(midpoint - width / 2, canvasWidth - padding - width));
  return { left, width };
}

export function createPreviewLayout(nodes: readonly { id: string; label: string }[], input: readonly PreviewLayoutInput[],
  viewportWidth: number, zoom: number, compact: boolean, measure: PreviewTextMeasure,
  family = '"Callflow Sans", sans-serif', numberDigits = String(input.length).length) {
  const titleSize = Math.max(12, 13 * zoom), annotationSize = Math.max(11, 11 * zoom);
  const titleFont = `500 ${titleSize}px ${family}`, annotationFont = `400 ${annotationSize}px ${family}`;
  const payloadTitleSize = Math.max(11, 11 * zoom), payloadTitleFont = `500 ${payloadTitleSize}px ${family}`;
  const numberSize = Math.max(9, 10 * zoom), headerSize = Math.max(10, 11 * zoom);
  const headerFont = `700 ${headerSize}px ${family}`;
  const gutter = measure('9'.repeat(Math.max(1, numberDigits)) + '.', `700 ${numberSize}px ${family}`) + 4 * zoom;
  const headerWidths = nodes.map(node => Math.ceil(Math.max(60 * zoom,
    measure(node.label, headerFont) + node.label.length * headerSize * .05 + 24 * zoom + 4)));
  const minimums = nodes.slice(1).map((_, index) => Math.max(48 * zoom,
    (headerWidths[index] + headerWidths[index + 1]) / 2 + 8 * zoom));
  const leading = (headerWidths[0] ?? 0) / 2 + 8;
  const trailing = (headerWidths[headerWidths.length - 1] ?? 0) / 2 + 8;
  const minimumWidth = leading + trailing + minimums.reduce((sum, gap) => sum + gap, 0);
  const canvasWidth = Math.max(viewportWidth || 800, minimumWidth);
  const preferred = 200 * zoom * (compact ? .8 : 1);
  const targets = minimums.map(minimum => Math.max(minimum, preferred));
  const spare = Math.max(0, canvasWidth - minimumWidth);
  const wanted = targets.reduce((sum, gap, index) => sum + gap - minimums[index], 0);
  let gaps = minimums.map((minimum, index) => minimum + (targets[index] - minimum) * Math.min(1, spare / (wanted || 1)));
  const centersFor = (widths: readonly number[]) => {
    const occupied = leading + trailing + widths.reduce((sum, width) => sum + width, 0);
    const centers = nodes.length ? [leading + Math.max(0, canvasWidth - occupied) / 2] : [];
    for (const gap of widths) centers.push(centers[centers.length - 1] + gap);
    return centers;
  };
  const indices = new Map(nodes.map((node, index) => [node.id, index]));
  const midpointFor = (row: PreviewLayoutInput, centers: readonly number[]) => {
    const source = centers[indices.get(row.source) ?? -1] ?? canvasWidth / 2;
    const target = centers[indices.get(row.target) ?? -1] ?? source;
    return (source + target) / 2;
  };
  const naturalWidth = (row: PreviewLayoutInput) => Math.max(measure(row.title, row.kind === 'payload' ? payloadTitleFont : titleFont) + gutter + (row.kind === 'payload' ? 24 : 16),
    row.annotation ? measure(row.annotation, annotationFont) + 12 : 0);
  // Exact duplicates cannot dominate gap allocation. Evaluate all endpoint spans,
  // including cross-lane exchanges, and retain a candidate only if reading improves.
  const variants = [...new Map(input.filter(row => row.kind === 'message' && row.source !== row.target)
    .map(row => [`${row.source}\n${row.target}\n${row.title}\n${row.annotation ?? ''}`, row])).values()]
    .sort((a, b) => a.source.localeCompare(b.source) || a.target.localeCompare(b.target) || a.title.localeCompare(b.title) || (a.annotation ?? '').localeCompare(b.annotation ?? ''));
  const quality = (centers: readonly number[]) => variants.reduce((score, row) => {
    const box = placePreviewLabel(midpointFor(row, centers), naturalWidth(row), canvasWidth, zoom);
    const title = wrapPreviewText(row.title, Math.max(1, box.width - gutter - 16), titleFont, measure, 2);
    const annotation = row.annotation ? wrapPreviewText(row.annotation, box.width - 12, annotationFont, measure, 3) : undefined;
    score[0] += Number(title.truncated);
    score[1] += Number(annotation?.truncated);
    score[2] += title.lines.length + (annotation?.lines.length ?? 0);
    return score;
  }, [0, 0, 0]);
  const better = (next: number[], previous: number[]) => {
    for (let index = 0; index < next.length; index++) if (next[index] !== previous[index]) return next[index] < previous[index];
    return false;
  };
  // Two bounded passes, no global solver or label-driven horizontal overflow.
  let score = quality(centersFor(gaps));
  let attempts = 0;
  for (let pass = 0; pass < 2; pass++) for (const row of variants) {
    if (attempts >= 24) break;
    const from = indices.get(row.source), to = indices.get(row.target);
    if (from == null || to == null) continue;
    const centers = centersFor(gaps);
    const box = placePreviewLabel(midpointFor(row, centers), naturalWidth(row), canvasWidth, zoom);
    if (!wrapPreviewText(row.title, Math.max(1, box.width - gutter - 16), titleFont, measure, 2).truncated) continue;
    if (measure(row.title, titleFont) > 2 * (Math.max(280, 340 * zoom) - gutter - 16)) continue;
    const start = Math.min(from, to), end = Math.max(from, to);
    const donors = gaps.map((gap, index) => index < start || index >= end ? Math.max(0, gap - minimums[index]) : 0);
    const available = donors.reduce((sum, value) => sum + value, 0);
    const amount = Math.min(available / 2, Math.max(16, box.width / 4));
    if (amount < 1) continue;
    const candidate = gaps.map((gap, index) => index >= start && index < end ? gap + amount / (end - start)
      : gap - amount * donors[index] / available);
    attempts++;
    const next = quality(centersFor(candidate));
    if (better(next, score)) { gaps = candidate; score = next; }
  }
  const centers = centersFor(gaps);
  const titleLineHeight = Math.ceil(titleSize * 1.45), annotationLineHeight = Math.ceil(annotationSize * 1.45);
  const descriptionSlots = new Map<number, { slot: number; count: number }>();
  for (let first = 0; first < input.length;) {
    if (input[first].kind !== 'description') { first++; continue; }
    let end = first + 1;
    while (end < input.length && input[end].kind === 'description') end++;
    for (let index = first; index < end; index++) descriptionSlots.set(index, { slot: index - first, count: end - first });
    first = end;
  }
  const rows = input.map((row, index) => {
    const sourceIndex = indices.get(row.source) ?? -1, targetIndex = indices.get(row.target) ?? -1;
    const source = centers[sourceIndex] ?? canvasWidth / 2, target = centers[targetIndex] ?? source;
    const self = row.kind === 'message' && sourceIndex === targetIndex && sourceIndex >= 0;
    const loopDirection = source <= canvasWidth / 2 ? 1 : -1;
    const loopWidth = Math.max(24, 32 * zoom);
    const arrowLeft = Math.min(source, self ? source + loopDirection * loopWidth : target);
    const arrowWidth = self ? loopWidth : Math.abs(target - source);
    const caption = placePreviewLabel(arrowLeft + arrowWidth / 2, naturalWidth(row), canvasWidth, zoom);
    let boxLeft = caption.left, boxWidth = caption.width;
    if (row.kind === 'message-group') return { ...row, sourceIndex, targetIndex, source, target, self,
      loopDirection, arrowLeft, arrowWidth, boxLeft, boxWidth,
      title: { lines: [], truncated: false }, annotationText: undefined, markerOffset: 0, arrowY: 0, annotationTop: 0,
      height: 44, titleSize, titleLineHeight };
    if (row.kind === 'operation') {
      const localGap = ((gaps[sourceIndex - 1] ?? preferred) + (gaps[sourceIndex] ?? preferred)) / 2;
      boxWidth = Math.min(canvasWidth - 16, Math.max(132, Math.min(240 * zoom, localGap - 16)));
      boxLeft = Math.max(8, Math.min(source - boxWidth / 2, canvasWidth - boxWidth - 8));
    }
    if (row.kind === 'description') {
      // A quiet annotation marker, not a prose row or an operation card.
      const { slot, count } = descriptionSlots.get(index)!;
      const columns = Math.max(1, Math.min(8, Math.floor(((viewportWidth || canvasWidth) - 24) / 28)));
      return { ...row, sourceIndex, targetIndex, source, target, self, loopDirection, arrowLeft, arrowWidth,
        boxLeft: 12 + slot % columns * 28, boxWidth: 24, title: { lines: [], truncated: false }, annotationText: undefined,
        markerOffset: Math.floor(slot / columns) * 28, arrowY: 0, annotationTop: 0,
        height: slot === count - 1 ? Math.ceil(count / columns) * 28 : 0, titleSize, titleLineHeight };
    }
    if (row.kind === 'payload') boxWidth = Math.min(canvasWidth - 16, Math.max(120, Math.min(340 * Math.max(1, zoom), naturalWidth(row))));
    const rowTitleSize = row.kind === 'payload' ? payloadTitleSize : titleSize;
    const rowTitleLineHeight = row.kind === 'payload' ? Math.ceil(payloadTitleSize * 1.45) : titleLineHeight;
    const title = wrapPreviewText(row.title, Math.max(1, boxWidth - (row.kind === 'message' || row.kind === 'payload' ? gutter : 0) - (row.kind === 'payload' ? 24 : 16)),
      row.kind === 'payload' ? payloadTitleFont : titleFont, measure, row.kind === 'payload' ? 3 : 2);
    const annotation = row.annotation ? wrapPreviewText(row.annotation, Math.max(1, boxWidth - 12), annotationFont, measure, 3) : undefined;
    const arrowY = 8 + title.lines.length * rowTitleLineHeight + 6;
    const annotationTop = arrowY + (self ? 24 : 6);
    const height = Math.ceil(Math.max(64 * zoom, 56, annotationTop + (annotation?.lines.length ?? 0) * annotationLineHeight + 12,
      row.kind === 'operation' ? 30 + title.lines.length * titleLineHeight + (annotation?.lines.length ?? 0) * annotationLineHeight : 0))
      + (row.messageNoteKey ? MESSAGE_NOTE_HEIGHT : 0);
    return { ...row, sourceIndex, targetIndex, source, target, self, loopDirection, arrowLeft, arrowWidth,
      boxLeft, boxWidth, title, annotationText: annotation, markerOffset: 0, arrowY, annotationTop, height, titleSize: rowTitleSize, titleLineHeight: rowTitleLineHeight };
  });
  let totalHeight = 0;
  const offsets = rows.map((row, index) => {
    const top = totalHeight + (row.descriptionLeadHeight ?? 0) + (row.beforeHeight ?? 0);
    totalHeight = top + row.height + (input[index].afterHeight ?? 0);
    return top;
  });
  offsets.push(totalHeight);
  return { centers, gaps, headerWidths, canvasWidth, rows, offsets, totalHeight: offsets[offsets.length - 1],
    headerHeight: Math.max(44, 60 * zoom), titleSize, titleLineHeight, annotationSize, annotationLineHeight,
    numberSize, numberGutter: gutter, headerSize };
}

/** First row whose bottom is below the requested coordinate (O(log n)). */
export function previewRowAt(offsets: readonly number[], top: number): number {
  let low = 0, high = Math.max(0, offsets.length - 1);
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (offsets[middle + 1] <= top) low = middle + 1;
    else high = middle;
  }
  return Math.min(low, Math.max(0, offsets.length - 2));
}

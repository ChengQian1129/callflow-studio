import { wrapPreviewText, type PreviewTextMeasure } from './previewLayout';

/** Original authored topics in reading order; this never merges their prose. */
export function descriptionEntryTopics(notes: readonly { title: string }[]) {
  const topics = notes.slice(0, 2).map(note => note.title.replace(/\s+/gu, ' ').trim() || 'Untitled description');
  const remaining = Math.max(0, notes.length - topics.length);
  return { topics, label: topics.join('; ') + (remaining ? `; ${remaining} more description${remaining === 1 ? '' : 's'}` : '') };
}

/** Reserve a measured line for each topic, including Unicode and long titles. */
export function fitDescriptionTopics(topics: readonly string[], width: number, font: string, measure: PreviewTextMeasure) {
  let truncated = false;
  const lines = topics.map(title => {
    const wrapped = wrapPreviewText(title, width, font, measure, 1);
    truncated ||= wrapped.truncated;
    let line = wrapped.lines[0];
    if (wrapped.truncated) {
      const boundary = line.lastIndexOf(' '), whole = `${line.slice(0, boundary).trimEnd()}…`;
      if (boundary > 0 && measure(whole, font) >= width * .6) line = whole;
      line = line.replace(/[\s,;:，；：]+…$/u, '…');
    }
    return line;
  });
  return { lines, truncated };
}

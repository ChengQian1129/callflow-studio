/** Source descriptions are independent of recording and Truth admission. */
export type SourceCase = {
  kind: 'source_case';
  id: string;
  title: string;
  availability: 'awaiting_reading' | 'unrecorded';
  reason: string;
  description: string;
  coverage: { imported: number; inventoried: number; complete: false };
  notes: Array<{ id: string; title: string; text: string; reference: string }>;
  choices: Array<{
    id: string;
    axis: 'condition' | 'failure';
    label: string;
    reason: string;
    noteIds: string[];
  }>;
};

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
const text = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
const keys = (value: Record<string, unknown>, names: string[]) => Object.keys(value).sort().join('|') === names.sort().join('|');

/** Fail closed on extra content, including invented steps or operation details. */
export function isSourceCase(value: unknown): value is SourceCase {
  if (!record(value) || !keys(value, ['kind', 'id', 'title', 'availability', 'reason', 'description', 'coverage', 'notes', 'choices'])
      || value.kind !== 'source_case' || !text(value.id) || !text(value.title) || !text(value.description)
      || !text(value.reason) || (value.availability !== 'awaiting_reading' && value.availability !== 'unrecorded')) return false;
  const coverage = value.coverage;
  if (!record(coverage) || !keys(coverage, ['imported', 'inventoried', 'complete']) || coverage.complete !== false
      || !Number.isInteger(coverage.imported) || !Number.isInteger(coverage.inventoried)
      || Number(coverage.imported) < 1 || Number(coverage.inventoried) < Number(coverage.imported)) return false;
  if (!Array.isArray(value.notes) || value.notes.length !== coverage.imported || !value.notes.every(note => record(note)
      && keys(note, ['id', 'title', 'text', 'reference']) && [note.id, note.title, note.text, note.reference].every(text))) return false;
  const ids = new Set(value.notes.map(note => note.id));
  if (ids.size !== value.notes.length || !Array.isArray(value.choices)) return false;
  return new Set(value.choices.map(choice => record(choice) ? choice.id : null)).size === value.choices.length
    && value.choices.every(choice => record(choice) && keys(choice, ['id', 'axis', 'label', 'reason', 'noteIds'])
      && [choice.id, choice.label, choice.reason].every(text) && (choice.axis === 'condition' || choice.axis === 'failure')
      && Array.isArray(choice.noteIds) && choice.noteIds.every(id => typeof id === 'string' && ids.has(id)));
}

/** Present schema constraints without exposing the storage format to readers. */
export function formatIeConstraint(value?: string): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  const unwrapped = trimmed.startsWith('(') && trimmed.endsWith(')') ? trimmed.slice(1, -1) : trimmed;
  const items = unwrapped.split(/,\s*(?=(?:format|len|enum|minimum|maximum|minLength|maxLength|pattern|minItems|maxItems)=)/);
  const entries = new Map(items.map(item => {
    const separator = item.indexOf('=');
    return [item.slice(0, separator), item.slice(separator + 1)] as const;
  }));
  const parts: string[] = [];
  if (entries.has('minimum') && entries.has('maximum')) {
    parts.push(`Range ${entries.get('minimum')}–${entries.get('maximum')}`);
    entries.delete('minimum'); entries.delete('maximum');
  }
  const labels: Record<string, string> = {
    format: 'Format', len: 'Length', enum: 'Options', minimum: 'Minimum', maximum: 'Maximum',
    minLength: 'Min length', maxLength: 'Max length', pattern: 'Pattern', minItems: 'Min items', maxItems: 'Max items',
  };
  for (const [key, content] of entries) parts.push(labels[key] ? `${labels[key]} ${content}` : `${key}=${content}`);
  return parts.join(' · ');
}

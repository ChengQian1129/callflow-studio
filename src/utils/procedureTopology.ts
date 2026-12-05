export interface TopologyTemplate {
  id: string;
  scenario: string;
  sut: Record<string, string>;
  simulator: Record<string, string>;
  requiredInterfaces: string[];
  optionalInterfaces: string[];
}
export interface ServiceTopology {
  id: string;
  name: string;
  source: string;
  templates: TopologyTemplate[];
}
const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const text = (value: unknown) => typeof value === 'string' ? value.trim() : '';
const strings = (value: unknown): string[] => Array.isArray(value)
  ? value.filter((item): item is string => typeof item === 'string' && !!item.trim()) : [];
const requirements = (value: unknown): Record<string, string> => Object.fromEntries(
  Object.entries(record(value)).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
);
/** Preserve service/template identity; never infer interface endpoints. */
export function normalizeServiceTopologies(value: unknown): ServiceTopology[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  return value.flatMap(item => {
    const raw = record(item);
    const id = text(raw.service_id), name = text(raw.test_service_name);
    if (!id || !name || seen.has(id)) return [];
    seen.add(id);
    const templateIds = new Set<string>();
    const templates = (Array.isArray(raw.active_templates) ? raw.active_templates : []).flatMap(item => {
      const rawTemplate = record(item), templateId = text(rawTemplate.active_id);
      if (!templateId || templateIds.has(templateId)) return [];
      templateIds.add(templateId);
      return [{ id: templateId, scenario: text(rawTemplate.dallas_scenario),
        sut: requirements(rawTemplate.sut), simulator: requirements(rawTemplate.simulator),
        requiredInterfaces: strings(rawTemplate.interfaces_required),
        optionalInterfaces: strings(rawTemplate.interfaces_optional) }];
    });
    return [{ id, name, source: text(raw.source), templates }];
  });
}

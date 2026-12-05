import type { TestStep } from '../types/ie';

export interface CompiledContextCaseRef {
  schema_version: 1;
  compiled_context_id: string;
  generation_id?: string;
  truth_profile?: 'canonical' | 'dallas_baseline';
  authority?: 'derived_stage_g' | 'operational_implementation';
  occurrence_ids: string[];
}

export const compiledContextRefsFromSteps = (steps: TestStep[]): CompiledContextCaseRef[] => {
  const refs = new Map<string, CompiledContextCaseRef>();

  for (const step of steps) {
    const contextId = step.compiled_context_id?.trim();
    if (!contextId) continue;
    const generationId = step.compiled_context_generation_id?.trim();
    const key = `${contextId}\u0000${generationId || ''}`;
    const current = refs.get(key) || {
      schema_version: 1 as const,
      compiled_context_id: contextId,
      ...(generationId ? { generation_id: generationId } : {}),
      ...(step.compiled_truth_profile ? { truth_profile: step.compiled_truth_profile } : {}),
      ...(step.compiled_context_authority ? { authority: step.compiled_context_authority } : {}),
      ...(step.compiled_knowledge_stage ? { knowledge_stage: step.compiled_knowledge_stage } : {}),
      ...(step.compiled_operational_authority ? { operational_authority: step.compiled_operational_authority } : {}),
      occurrence_ids: [],
    };
    const occurrenceId = step.compiled_occurrence_id?.trim();
    if (occurrenceId && !current.occurrence_ids.includes(occurrenceId)) {
      current.occurrence_ids.push(occurrenceId);
    }
    refs.set(key, current);
  }

  return [...refs.values()]
    .map(ref => ({ ...ref, occurrence_ids: [...ref.occurrence_ids].sort() }))
    .sort((left, right) =>
      left.compiled_context_id.localeCompare(right.compiled_context_id)
      || (left.generation_id || '').localeCompare(right.generation_id || ''),
    );
};

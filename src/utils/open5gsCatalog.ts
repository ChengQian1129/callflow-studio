export type Open5gsSourceCase = {
  id: string;
  suite: string;
  group: string;
  source_function: string;
  source_case_index: number;
  source_definition_line: number | null;
  source_registration_line: number | null;
  source_file: string;
  protocols: string[];
  build_status: 'active_default_build' | 'inactive_default_build';
  execution_status: 'native_executed' | 'active_unverified' | 'excluded_by_default_build_preprocessor';
  verification_status: 'verified_native_case_view' | 'native_artifacts_not_passed' | 'missing_native_case_view' | 'source_level_only';
  capture_id?: string;
  native_case_index?: number;
  step_count?: number;
  reason_code?: string;
  reason?: string;
  flow_outline?: string[];
};

export type Open5gsSourceCaseCatalog = {
  schema_version: number;
  scope: string;
  open5gs_version: string;
  source_inventory: {
    registered_case_count: number;
    default_build_active_case_count: number;
    default_build_inactive_case_count: number;
    verified_native_case_view_count: number;
  };
  entries: Open5gsSourceCase[];
};

export type Open5gsCaseEvidenceFilter = 'all' | 'native' | 'source-only';

export function filterOpen5gsSourceCases(
  entries: Open5gsSourceCase[],
  query: string,
  suite: string,
  evidence: Open5gsCaseEvidenceFilter,
): Open5gsSourceCase[] {
  const normalized = query.trim().toLocaleLowerCase();
  return entries.filter(entry => {
    if (suite !== 'all' && entry.suite !== suite) return false;
    if (evidence === 'native' && entry.verification_status !== 'verified_native_case_view') return false;
    if (evidence === 'source-only' && entry.verification_status !== 'source_level_only') return false;
    if (!normalized) return true;
    const searchable = [
      entry.suite,
      entry.group,
      entry.source_function,
      entry.source_file,
      ...entry.protocols,
      entry.reason,
      ...(entry.flow_outline || []),
    ].filter(Boolean).join(' ').toLocaleLowerCase();
    return searchable.includes(normalized);
  });
}

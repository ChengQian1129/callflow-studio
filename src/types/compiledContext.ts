export type ReadinessState =
  | 'unavailable'
  | 'candidate'
  | 'source_bound'
  | 'reviewed'
  | 'runtime_verified'
  | 'stale'
  | 'contradicted';

export interface CompiledContextSelection {
  scope_id: string;
  release_id: string;
  tool_snapshot_id: string;
  service_id: string;
  template_id: string;
  topology_id: string;
  procedure_id: string;
  variant_id: string;
  path_id: string;
}

export interface ReadinessComponent {
  required_by_profile: boolean;
  status: ReadinessState;
  claim_refs: string[];
  required_items: number;
  satisfied_items: number;
  excluded_items: number;
  open_items: number;
}

export interface CompiledReadiness {
  profile: string;
  eligible: boolean;
  blocking_work_item_ids: string[];
  l0: ReadinessComponent;
  l1: ReadinessComponent;
  l2: ReadinessComponent;
  l3: ReadinessComponent;
  l4: ReadinessComponent;
  runtime: ReadinessComponent;
}

export interface CompiledIE {
  ie_id: string;
  definition: {
    message_id: string;
    ie_path: string[];
    name: string;
    presence: 'mandatory' | 'conditional' | 'optional' | 'prohibited' | 'unknown';
    parent_applicability: string;
    condition_refs?: string[];
    type_ref?: string;
  };
  applicability_state: ReadinessState;
  tool_capability: null | {
    encode: string;
    decode: string;
    scenario_result: string;
  };
  value_binding: null | {
    source_classification: string;
    chain_status: string;
    node_refs: string[];
  };
  evidence_refs: string[];
}

export interface CompiledOccurrence {
  occurrence_id: string;
  source_step_id: string;
  ordinal: number;
  message: {
    message_id: string;
    protocol: string;
    message: string;
    from: string;
    to: string;
  };
  tool_capability: {
    projection_state: ReadinessState;
    projection: null | Record<string, unknown>;
  };
  ies: CompiledIE[];
  evidence_refs: string[];
  runtime_observation_refs: string[];
}

export interface CompiledContext {
  schema_version: 1;
  kind: 'compiled_context' | 'dallas_operational_compiled_context';
  compiled_context_id: string;
  truth_profile?: 'canonical' | 'dallas_baseline';
  authority?: 'derived_stage_g' | 'operational_implementation';
  maturity?: 'candidate';
  publication_allowed?: false;
  baseline_id?: string;
  context: CompiledContextSelection;
  readiness: CompiledReadiness;
  topology: {
    projection_state: ReadinessState;
    projection: null | Record<string, unknown>;
  };
  occurrences: CompiledOccurrence[];
  transitions: Array<{
    transition_id: string;
    relation: string;
    ordering: string;
    from_occurrence_ref: string | null;
    to_occurrence_ref: string | null;
    condition_refs: string[];
    evidence_refs: string[];
  }>;
  open_work_items: Array<{
    work_item_id: string;
    classification: string;
    subject_id: string;
    description: string;
    claim_refs: string[];
  }>;
}

export interface CompiledContextCatalogEntry {
  compiled_context_id: string;
  truth_profile: 'canonical' | 'dallas_baseline';
  authority: 'derived_stage_g' | 'operational_implementation';
  maturity: 'design_proof' | 'candidate_incomplete' | 'compile_ready';
  context: CompiledContextSelection;
  readiness: {
    profile: string;
    eligible: boolean;
    components: Record<'l0' | 'l1' | 'l2' | 'l3' | 'l4' | 'runtime', ReadinessState>;
    blocking_work_item_count: number;
  };
  occurrence_count: number;
  ie_count: number;
}

export interface CompiledContextCatalogResponse {
  api_version: 'v1';
  generation_id: string;
  default_context_id: string;
  publication_allowed: false;
  items: CompiledContextCatalogEntry[];
  count: number;
  total: number;
  offset: number;
  limit: number;
}

export interface CompiledContextDetailResponse {
  api_version: 'v1';
  generation_id: string;
  publication_allowed: false;
  catalog_entry: CompiledContextCatalogEntry;
  compiled_context: CompiledContext;
}

export interface ProductReadinessComponent {
  status: ReadinessState;
  required_items: number;
  satisfied_items: number;
  open_items: number;
  summary: string;
}

export interface ProductL0IE {
  ie_ref: string;
  name: string;
  normalized_path: string;
  presence: 'mandatory' | 'conditional' | 'optional' | 'unknown';
  identifier_candidate: string;
  type_candidate: string | null;
  criticality_candidate: string | null;
  encoder_candidate: string | null;
  decoder_candidate: string | null;
  capability: {
    schema_declared: boolean;
    encode_declared: boolean;
    decode_declared: boolean;
    scenario_exercised: 'true' | 'false' | 'not_assessed';
    runtime_observed: 'true' | 'false' | 'not_assessed';
  };
  constraints: {
    status: 'unknown' | 'partial';
    enum_candidates: Array<{ symbolic_value: string; encoded_macro: string; encoded_value?: unknown }>;
    encoded_component_bit_widths: number[];
    range_candidates: Array<{ value_expression: string; minimum: number; maximum: number; basis: string }>;
    decoder_default_candidates: string[];
  };
  children: ProductL0IE[];
  semantic_status: 'not_assessed';
  evidence_refs: string[];
}

export interface ProductOccurrence {
  occurrence_id: string;
  ordinal: number;
  source_node_ref: string;
  lineage: string[];
  message: {
    protocol: string;
    name: string;
    from: string;
    to: string;
    semantic_level: 'wire' | 'logical';
    truth_ref?: string;
    l0_binding_status: 'exact' | 'candidate' | 'unresolved';
  };
  knowledge_status: string;
  l0_message_shape: {
    knowledge_stage: 'dallas_bootstrap';
    operational_authority: 'pinned_dallas_source';
    semantic_authority: 'applicable_standards';
    semantic_status: 'not_assessed';
    disposition: 'ie_inventory_extracted' | 'no_structural_ie_evidence' | 'non_wire_discovery' | 'message_not_in_dallas_roster';
    message_candidate_ref?: string;
    ie_count: number;
    nested_ie_count: number;
    ies: ProductL0IE[];
    reason: string;
  };
  l1_behavior: {
    knowledge_stage: 'dallas_bootstrap';
    operational_authority: 'pinned_dallas_source';
    semantic_authority: 'applicable_standards';
    disposition: 'blocked_on_l0_message_binding' | 'no_message_bound_fragment' | 'source_bound_fragment_candidate' | 'ambiguous_fragment_candidates';
    network_e2e_composition_status: 'not_composed';
    transition_count: number;
    transition_refs: string[];
    local_link_classification_status: 'unavailable' | 'classified';
    call_link_count: number;
    call_link_refs: string[];
    resolved_call_link_count: number;
    state_link_count: number;
    state_link_refs: string[];
    resolved_state_link_count: number;
    transport_trace_count: number;
    transport_trace_refs: string[];
    direct_transport_trace_count: number;
    boundary_candidate_count: number;
    boundary_candidate_refs: string[];
    bilateral_strong_boundary_count: number;
    directional_boundary_candidate_count: number;
    transport_backed_boundary_count: number;
    boundary_transport_status: 'unavailable' | 'outbound_only' | 'transport_backed';
    boundary_direction_status: 'unavailable' | 'unresolved' | 'partially_candidate';
    cross_simulator_candidates: string[];
    simulator_candidates: string[];
    module_candidates: string[];
    state_candidates: string[];
    reason: string;
  };
  dallas_coverage: {
    status: string;
    confidence: string;
    source_endpoint: string;
    destination_endpoint: string;
    candidate_simulator_roles: string[];
    evidence_refs: string[];
  };
  value_binding_status: 'resolved' | 'partial' | 'blocked_on_ie_inventory' | 'not_applicable';
  deployment_route: {
    route_ref: string;
    from_instance_ref: string;
    to_instance_ref: string;
    interface_refs: string[];
    carrier_occurrence_refs: string[];
    binding_status: string;
    visibility: string;
  };
  runtime_observation_refs: string[];
}

export interface ProductContext {
  schema_version: 2;
  kind: 'compiled_product_context';
  compiled_context_id: string;
  knowledge_stage: 'dallas_bootstrap';
  normative_completeness_claim_allowed: false;
  publication_allowed: false;
  authority: {
    semantic: 'applicable_standards';
    implementation: 'pinned_dallas_source';
    execution: 'selected_deployment_template';
  };
  selection: {
    domain: { release_id: string; procedure_id: string; profile_id: string; path_id: string };
    implementation: { tool: 'Dallas'; snapshot_ref: string; coverage_ref: string };
    values: { provider_id: string; plan_ref: string };
    deployment: { template_key: string; template_ref: string };
    readiness_target: 'study' | 'implementation' | 'runtime';
  };
  procedure: {
    path_ref: string;
    graph_ref: string;
    graph_relative_status: string;
    roles: string[];
    stage_count: number;
    occurrence_count: number;
    outcome: { outcome_type: string; label: string };
  };
  stages: Array<Record<string, unknown>>;
  occurrences: ProductOccurrence[];
  transitions: Array<Record<string, unknown>>;
  readiness: {
    target: 'study' | 'implementation' | 'runtime';
    eligible: boolean;
    components: Record<'l0' | 'l1' | 'l2' | 'l3' | 'l4' | 'runtime', ProductReadinessComponent>;
    blocking_work_item_refs: string[];
  };
  open_work_items: Array<{ work_item_id: string; layer: string; classification: string; subject_ref: string; description: string }>;
}

export interface ProductContextCatalogEntry {
  compiled_context_id: string;
  procedure_id: string;
  profile_id: string;
  release_id: string;
  tool: 'Dallas';
  tool_snapshot_ref: string;
  deployment_template_key: string;
  readiness_target: string;
  eligible: boolean;
  occurrence_count: number;
  role_count: number;
  coverage_counts: Record<string, number>;
  readiness_components: Record<'l0' | 'l1' | 'l2' | 'l3' | 'l4' | 'runtime', ReadinessState>;
}

export interface ProductContextCatalogResponse {
  api_version: 'v2';
  generation_id: string;
  default_context_id: string;
  publication_allowed: false;
  items: ProductContextCatalogEntry[];
  count: number;
  total: number;
  offset: number;
  limit: number;
}

export interface ProductContextDetailResponse {
  api_version: 'v2';
  generation_id: string;
  publication_allowed: false;
  catalog_entry: ProductContextCatalogEntry;
  compiled_context: ProductContext;
}

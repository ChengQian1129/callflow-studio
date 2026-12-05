export type CoreIntent =
  | 'explain_flow'
  | 'generate_case'
  | 'edit_case'
  | 'optimize_ie'
  | 'troubleshoot'
  | 'clarify'
  | 'summarize';

export type WorkspaceApplyMode = 'append' | 'replace';
export type SupportIdxEntry = {
  map: Record<string, string>;
  list?: string[];
};

export type ApplySequenceOptions = {
  mode?: WorkspaceApplyMode;
  previewId?: string;
  idxEntry?: SupportIdxEntry;
};

// --- New unified flow-editing schema (forward compatible with Intent→Editor→Critic pipeline) ---

export type ChangeKind = 'expand' | 'shrink' | 'refactor' | 'replace_all' | 'auto';

export interface AssistantControl {
  entry_point: 'chat' | 'ie_drawer' | 'preview_selection' | 'workspace_toolbar';
  edit_target?: 'ai_preview' | 'workspace' | 'none';
  focus_preview_id?: string | null;
  focus_step_ids?: string[];
  focus_ie_ids?: string[];
  user_change_hint?: ChangeKind;
  prior_step_count?: number;
  preview_action_hint?: 'append' | 'replace' | 'branch' | 'keep' | 'clear' | 'auto';
  // Keep legacy fields for compatibility
  allowed_intents?: CoreIntent[];
  expected_change?: string;
}

export interface FlowStep {
  id: string;
  index?: number;
  from: string;
  to: string;
  messageName: string;
  description?: string;
  ieRefs?: FlowStepIeRef[];
}

export interface FlowStepIeRef {
  ieId: string;
  path: string;
  valuePreview?: string;
}

export interface FlowEditIntent {
  user_goal: string;
  change_kind: ChangeKind;
  must_preserve?: string[];
  may_remove_steps?: boolean;
  may_reorder_steps?: boolean;
  target_scope?: 'current_draft' | 'workspace_case';
  need_clarification: boolean;
  clarifying_questions?: string[];
  confidence?: number;
}

export interface AssistantMeta {
  primary_intent:
    | 'edit_flow'
    | 'generate_flow'
    | 'explain'
    | 'optimize_ie'
    | 'troubleshoot'
    | 'clarify'
    | 'summarize';
  secondary_intents?: string[];
  confidence?: number;
  change_kind?: ChangeKind;
}

export interface ChangeSummary {
  preserved_segments?: string[];
  added_segments?: string[];
  removed_segments?: string[];
  structural_changes?: string[];
}

export interface FlowEditResponse {
  meta: AssistantMeta;
  natural_language: string;
  full_flow_steps?: FlowStep[];
  change_summary?: ChangeSummary;
  ie_suggestions?: IESuggestion[];
  clarifying_questions?: ClarifyingQuestionPayload[];
}

export interface IntentMeta {
  intents: CoreIntent[];
  primary_intent: CoreIntent | null;
  confidence?: number;
}

export type AssistantIntentMeta = Partial<IntentMeta> & Record<string, unknown>;

export type ClarifyingQuestionPayload =
  | string
  | {
      id?: string;
      uid?: string;
      text?: string;
      question?: string;
      label?: string;
    };

export interface ClarifyingQuestion {
  id: string;
  text: string;
  raw?: ClarifyingQuestionPayload;
}

export interface AssistantResponse {
  meta: IntentMeta;
  natural_language: string;
  test_case_steps?: GeneratedStep[];
  full_flow_steps?: GeneratedStep[];
  ie_suggestions?: IESuggestion[];
  diagnostics?: DiagnosticItem[];
  clarifyingQuestions?: ClarifyingQuestionPayload[];
  clarifying_questions?: ClarifyingQuestionPayload[];
}

export type AssistantIntent =
  | 'case_generation'
  | 'troubleshooting'
  | 'clarification_needed'
  | 'general'
  | 'mixed'
  | null;

export interface IEValueOverride {
  key: string;
  value: string;
  path?: string[];
  iePath?: string[];
  ie_path?: string[];
  nodeId?: string;
  'node_id'?: string;
}

export interface MessageKeyBase {
  family?: string;
  protocol?: string;
  message?: string;
  type?: string;
  from?: string;
  to?: string;
  release?: string;
}

export interface HttpSbiKey extends MessageKeyBase {
  protocol?: 'HTTP/SBI';
  interface?: string;
  operation?: string;
  http_method?: string;
  http_status?: string;
  http_uri_template?: string;
  http?: {
    method?: string;
    status?: string;
    uri_template?: string;
    uri?: string;
    [key: string]: unknown;
  };
}

export interface PfcpKey extends MessageKeyBase {
  protocol?: 'PFCP';
  pfcp_msg_type?: number | string;
}

export interface GtpKey extends MessageKeyBase {
  protocol?: 'GTPv2-C' | 'GTPv1-C';
  gtp_message_type?: number | string;
  gtp_msg_type?: number | string;
}

export interface DiameterKey extends MessageKeyBase {
  protocol?: 'DIAMETER';
  diameter_command_code?: number | string;
  diameter_app_id?: number | string;
}

export interface SipKey extends MessageKeyBase {
  protocol?: 'SIP';
  sip_method?: string;
  sip_status?: string;
}

export interface NasNgapKey extends MessageKeyBase {
  protocol?:
    | 'NAS-5GS'
    | 'NAS-EPS'
    | 'NGAP'
    | 'RRC'
    | 'RRC-LTE'
    | 'S1AP'
    | 'SGsAP'
    | 'RANAP'
    | 'BSSAP'
    | 'MAP'
    | 'RADIUS'
    | 'IKEv2';
}

export type MessageKey =
  | HttpSbiKey
  | PfcpKey
  | GtpKey
  | DiameterKey
  | SipKey
  | NasNgapKey
  | MessageKeyBase;

interface StepCommon {
  uid?: string;
  id: string;
  label: string;
  protocol: string;
  src: string;
  dst: string;
  summary?: string;
  ie_values?: IEValueOverride[];
  srcNode?: string;
  src_node?: string;
  dstNode?: string;
  dst_node?: string;
  messageId?: string;
  message_id?: string;
  source?: 'core' | 'ai_stub' | 'custom';
  isNewMessage?: boolean;
  is_new_message?: boolean;
  applyable?: boolean;
  validation_errors?: string[];
  doc_status?: string;
}

interface StepWithIdx {
  messageIdx: string;
  message_idx?: string;
  messageKey?: never;
  message_key?: never;
}

interface StepWithKey {
  messageIdx?: null;
  message_idx?: null;
  messageKey: MessageKey;
  message_key?: MessageKey;
}

interface StepUnbound {
  messageIdx?: null;
  message_idx?: null;
  messageKey?: never;
  message_key?: never;
}

export type GeneratedStep = StepCommon & (StepWithIdx | StepWithKey | StepUnbound);

export type OptimizationSuggestion = {
  uid?: string;
  message_id: string;
  overrides: Record<string, string>;
  reason?: string;
};

export type IESuggestionType = 'change_value' | 'add_ie' | 'remove_ie' | 'explain';

export interface IESuggestion {
  ie_id: string;
  type: IESuggestionType;
  rationale: string;
  recommended_value?: string;
  affected_step_ids?: string[];
}

export interface ClarificationOption {
  id: string;
  label: string;
}

export interface DiagnosticItem {
  id?: string;
  title?: string;
  message_ids: string[];
  issue: string;
  suggestion: string;
  severity?: 'info' | 'warning' | 'error';
  ie?: string;
  confidence?: number;
  description?: string;
  related_step_ids?: string[];
  related_ie_ids?: string[];
}

export interface FollowupAction {
  id?: string;
  label: string;
  description?: string;
  action?: string;
}

export type AIPreviewSource = 'chat' | 'image_upload';

export type PreviewIntent = 'generation' | 'troubleshooting' | 'clarification' | 'general' | 'mixed';

export type PreviewFeatureTag = 'steps' | 'diagnostics' | 'clarifications' | 'ie_suggestions';

export interface PreviewAttachmentSummary {
  imageCount: number;
  otherCount: number;
}

export interface AIPreviewEntry {
  id: string;
  steps: GeneratedStep[];
  displaySteps?: GeneratedStep[];
  createdAt: string;
  updatedAt?: string;
  revision?: number;
  state?: 'new' | 'edited' | 'applied' | 'stale';
  appliedAtStepCount?: number;
  title?: string;
  notes?: string;
  naturalLanguage?: string;
  supportToken?: string;
  idxEntry?: SupportIdxEntry;
  source: AIPreviewSource;
  sourceMessageId?: string;
  sourceMessageIndex?: number;
  intent?: PreviewIntent;
  featureTags?: PreviewFeatureTag[];
  diagnostics?: DiagnosticItem[];
  ieSuggestions?: IESuggestion[];
  clarificationOptions?: ClarificationOption[];
  clarifyingQuestions?: ClarifyingQuestion[];
  followups?: FollowupAction[];
  attachments?: PreviewAttachmentSummary;
  meta?: AssistantIntentMeta;
  previewAction?: 'keep' | 'replace' | 'append' | 'clear' | null;
  basePreviewId?: string | null;
  isPending?: boolean;
  syncError?: string;
}

export type PreviewSelectionSource = 'workspace' | 'ai_preview';

export interface MessageSelectionItem {
  kind: 'message_step';
  source: PreviewSelectionSource;
  previewId?: string;
  stepUid?: string;
  messageId?: string;
  index: number;
  label: string;
  focusHint?: string;
}

export interface IESelectionItem {
  kind: 'ie_field';
  source: PreviewSelectionSource;
  previewId?: string;
  stepUid?: string;
  messageId?: string;
  index: number;
  label: string;
  iePath: string[];
  pathKey?: string;
  nodeId?: string;
  pathIds?: string[];
  value?: string;
  focusHint?: string;
}

export interface TraceSelectionItem {
  kind: 'ie_trace';
  source: PreviewSelectionSource;
  previewId?: string;
  ieName: string;
  occurrences: {
    messageId: string;
    index: number;
    label?: string;
    iePath?: string[];
    value?: string;
    stepUid?: string;
    pathKey?: string;
    nodeId?: string;
    pathIds?: string[];
    matchKind?: 'node' | 'path';
    evidenceSource?: 'capture' | 'truth';
  }[];
  focusHint?: string;
}

export type PreviewSelectionItem = MessageSelectionItem | IESelectionItem | TraceSelectionItem;

export interface PreviewSelection {
  id: string;
  modeHint?: 'focus' | 'manual';
  source: PreviewSelectionSource;
  previewId?: string;
  title: string;
  promptTemplate?: string;
  items: PreviewSelectionItem[];
}

export interface AIExplainSpecRef {
  name: string;
  section?: string;
  note?: string;
  url?: string;
}

export interface AIExplainWhatIf {
  variant: string;
  effect?: string;
  risk?: string;
}

export interface AIExplainOccurrenceTarget {
  step_uid?: string;
  message_id?: string;
  index_in_flow?: number;
  ie_path?: string[];
  ie_path_key?: string;
  node_id?: string;
}

export interface AIExplainTarget {
  kind: PreviewSelectionItem['kind'];
  step_uid?: string;
  message_id?: string;
  index_in_flow?: number;
  ie_path?: string[];
  ie_name?: string;
  ie_path_key?: string;
  node_id?: string;
  occurrence_refs?: AIExplainOccurrenceTarget[];
}

export interface AIExplanation {
  id?: string;
  target: AIExplainTarget;
  summary?: string;
  details_md?: string;
  spec_refs?: AIExplainSpecRef[];
  what_if?: AIExplainWhatIf[];
}

export interface ConversationSummary {
  conversationId: string;
  title: string | null;
  summary?: string | null;
  lastMessageAt?: string | null;
  lastIntent?: string | null;
  messageCount?: number;
  isArchived?: boolean;
  createdAt?: string | null;
  updatedAt?: string | null;
}

export interface SelectionActionNotice {
  id?: string;
  message: string;
  tone?: 'info' | 'warning' | 'error';
  sticky?: boolean;
}

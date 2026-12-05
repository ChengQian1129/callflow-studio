import type {
  AIExplanation,
  AssistantIntent,
  AssistantIntentMeta,
  ClarificationOption,
  ClarifyingQuestion,
  CoreIntent,
  DiagnosticItem,
  FollowupAction,
  GeneratedStep,
  IESuggestion,
  OptimizationSuggestion,
  PreviewAttachmentSummary,
  PreviewSelection,
} from './ai';

export type AttachmentKind = 'image' | 'other';

export interface ChatAttachment {
  id: string;
  name: string;
  kind: AttachmentKind;
  size: number;
}

export type TaskHint = 'auto' | 'generation' | 'troubleshooting' | 'clarification';

export interface AgentActivity {
  id: string;
  tool: string;
  status: 'running' | 'completed' | 'failed';
  elapsed_ms?: number;
  input_summary?: string;
  result_summary?: string;
}

export type OptimizationResult = {
  suggestions?: OptimizationSuggestion[];
  conflicts?: Array<{ ie?: string; details?: string }>;
  alignments?: Record<string, string>;
  [key: string]: unknown;
};

export interface ChatMessageData {
  agentRun?: {
    revision: string;
    queries: Array<{ tool: string; success: boolean; elapsed_ms: number }>;
    activities?: AgentActivity[];
  };
  intent?: AssistantIntent | null;
  test_case_steps?: GeneratedStep[];
  full_flow_steps?: GeneratedStep[];
  previewId?: string;
  diagnostics?: DiagnosticItem[];
  reference_flow?: GeneratedStep[];
  clarificationOptions?: ClarificationOption[];
  clarificationReplyTo?: string;
  clarificationChoiceId?: string;
  notes?: string;
  naturalLanguage?: string;
  ie_suggestions?: IESuggestion[];
  clarifyingQuestions?: ClarifyingQuestion[];
  optimization_result?: OptimizationResult;
  followups?: FollowupAction[];
  meta?: Record<string, unknown>;
  intentMeta?: AssistantIntentMeta;
  coreIntents?: CoreIntent[];
  primaryCoreIntent?: CoreIntent | null;
  intentConfidence?: number;
  taskHint?: TaskHint;
  isStreaming?: boolean;
  explanations?: AIExplanation[];
  questionSelection?: PreviewSelection;
  flowReferenceStepIds?: string[];
  flowReferenceMessageIds?: Record<string, string>;
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  timestamp: number;
  conversationId?: string;
  contextSnapshot?: string;
  previewSnapshot?: string;
  attachments?: ChatAttachment[];
  attachmentSummary?: PreviewAttachmentSummary;
  sequenceNumber?: number;
  controlJson?: string;
  sessionSummary?: string;
  historySummary?: string;
  focusSummary?: string;
  focusIE?: string;
  data?: ChatMessageData;
}

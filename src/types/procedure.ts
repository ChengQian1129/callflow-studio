import type { TestStep } from './ie';

export type ProcedureShelfSource = 'ai' | 'workspace' | 'custom' | 'public' | 'shelf' | 'unknown';

export interface ProcedureShelfItem {
  id: string;
  title: string;
  steps: TestStep[];
  source: ProcedureShelfSource;
  createdAt: string;
  updatedAt?: string;
  previewId?: string;
  notes?: string;
  version?: number;
}

export interface ProcedureLibraryItem {
  caseId: number;
  title: string;
  steps: TestStep[];
  source: Extract<ProcedureShelfSource, 'public' | 'custom'>;
  isPublic: boolean;
  ownerEmail?: string;
  updatedAt?: string;
  aiReview?: {
    verdict?: 'pass' | 'needs_fix' | 'reject';
    score?: number;
    summary?: string;
    publish_recommendation?: 'private' | 'public';
    issues?: Array<{
      severity?: 'info' | 'warning' | 'error';
      title?: string;
      detail?: string;
      stepIds?: string[];
      suggestedFix?: string;
    }>;
    suggested_tags?: string[];
    clarifying_questions?: string[];
  };
  aiReviewAt?: string;
  reviewStatus?: string;
}

export interface PublicProcedureListResponse {
  items: Array<{
    id: number;
    name: string;
    is_public: boolean;
    updated_at?: string | null;
    created_at?: string | null;
    owner?: { id: number; email: string } | null;
    step_count?: number;
    meta?: Record<string, unknown>;
    steps?: TestStep[];
  }>;
  count: number;
  total: number;
  offset: number;
  limit: number;
}

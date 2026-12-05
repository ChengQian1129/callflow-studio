export interface CaseOwner {
  id: number;
  email: string;
}

export interface CaseRecord {
  id: number;
  name: string;
  content: string;
  updated_at: string;
  is_public: boolean;
  conversation_id: string;
  is_owner?: boolean;
  owner?: CaseOwner;
  revision?: number;
}

/** A continuation hint, always revalidated against the authenticated server. */
export interface SavedCaseLink { ownerId: number; caseId: number; revision: number }

export interface PendingCaseWrite {
  id: string;
  ownerId: number;
  method: 'POST' | 'PUT';
  path: string;
  revision?: number;
  body: string;
  source: { caseName: string; conversationId: string; isPublicCase: boolean };
  intent: { forceNew: boolean; resetConversation: boolean; kind: 'case' | 'procedure' };
}

export interface CasesResponse {
  owned: CaseRecord[];
  public: CaseRecord[];
}


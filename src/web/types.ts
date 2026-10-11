export type View = 'management' | 'ontology' | 'ontology-graph' | 'home' | 'search' | 'research' | 'documents' | 'graph' | 'knowledge' | 'agent' | 'tasks' | 'workflows' | 'review' | 'approvals' | 'operations' | 'users' | 'account';
export type Json = Record<string, any>;

export type Approval = {
  id: string;
  summary: string;
  risk_level: string;
  requested_by: string;
  expires_at: string;
  diff?: unknown;
  preview?: unknown;
  request_type?: string;
  can_decide?: boolean;
};

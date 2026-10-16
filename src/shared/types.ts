export type SecurityLabel = 'public' | 'internal' | 'confidential' | 'restricted';
export type KnowledgeStatus = 'candidate' | 'validated' | 'approved' | 'published' | 'deprecated' | 'superseded';

export interface Principal {
  tenantId: string;
  principalId: string;
  displayName: string;
  roles: string[];
  collectionIds: string[];
  projectIds: string[];
  clearance: SecurityLabel;
  locale: string;
  agent?: {
    connectionId: string;
    ownerId: string;
    scopes: string[];
    credentialId: string;
  };
}

export interface EffectiveScope {
  tenantId: string;
  principalId: string;
  pushdown: {
    collectionIds: string[];
    projectIds: string[];
    securityLabelMax: SecurityLabel;
    statuses: string[];
  };
  aclFingerprint: string;
  evaluatedAt: string;
  policyVersions: string[];
  aclPrincipalId?: string;
}

export interface StageTiming {
  stage: string;
  elapsedMs: number;
  budgetMs: number;
  withinBudget: boolean;
}

export interface EvidenceRef {
  evidenceId: string;
  documentId: string;
  documentTitle: string;
  fragmentId: string;
  quote: string;
  location: string;
  resourceUri: string;
  confidence: number;
  securityLabel: SecurityLabel;
  translated?: boolean;
}

export interface SearchResultDiagnostics {
  keywordScore: number;
  vectorScore: number;
  graphScore: number;
  metadataFilterHits: Record<string, boolean>;
  rrfRankInputs: Array<{
    route: 'keyword' | 'ngram' | 'vector' | 'graph';
    rank: number;
    weight: number;
    contribution: number;
  }>;
  rrfFusedScore: number;
  appliedFilters: Record<string, string | string[]>;
}

export interface SearchResult {
  id: string;
  type: 'document' | 'fragment' | 'entity' | 'wiki' | 'faq' | 'project' | 'person' | 'process';
  title: string;
  snippet: string;
  score: number;
  documentId?: string;
  collectionId?: string;
  projectId?: string;
  securityLabel: SecurityLabel;
  updatedAt: string;
  evidence?: EvidenceRef;
  matchedBy: string[];
  diagnostics?: SearchResultDiagnostics;
}

export interface QueryPlan {
  intent: 'lookup' | 'how_to' | 'compare' | 'impact' | 'recent' | 'explore';
  locale: string;
  normalizedQuery: string;
  expandedTerms: string[];
  entityIds: string[];
  routes: Array<'keyword' | 'ngram' | 'vector' | 'graph' | 'metadata'>;
  filters: Record<string, string | string[]>;
  ontologyVersion?: string;
  ontologyMatches?: Array<{ kind: 'class' | 'property' | 'relation' | 'constraint'; name: string }>;
  ontologyRelationTypes?: string[];
  retrievalWarnings?: Array<'GRAPH_RETRIEVAL_LIMIT' | 'EMBEDDING_INDEX_INCOMPLETE' | 'VECTOR_RETRIEVAL_LIMIT' | 'ANSWER_VERIFICATION_FAILED'>;
}

export interface SearchResponse {
  query: string;
  total: number;
  results: SearchResult[];
  plan: QueryPlan;
  stages: StageTiming[];
  correlationId: string;
  truncated: boolean;
  cursor?: string;
  cache: 'hit' | 'miss';
}

export interface AnswerSentence {
  text: string;
  evidenceIds: string[];
}

export interface AnswerResponse {
  answerStatus: 'supported' | 'partial' | 'insufficient' | 'conflicting' | 'stale';
  summary: string;
  sentences: AnswerSentence[];
  evidence: EvidenceRef[];
  related: SearchResult[];
  plan: QueryPlan;
  stages: StageTiming[];
  correlationId: string;
  comparison?: {
    subjects: string[];
    common: AnswerSentence[];
    differences: Array<{ subject: string; points: AnswerSentence[] }>;
  };
  gap?: {
    gapId: string;
    question: string;
    suggestions: string[];
  };
}

export interface GraphNode {
  id: string;
  type: string;
  label: string;
  identityKind?: import('./entity-identity.js').EntityIdentityKind;
  summary?: string;
  securityLabel: SecurityLabel;
  x?: number;
  y?: number;
}

export interface GraphEdge {
  id: string;
  source: string;
  target: string;
  type: string;
  label: string;
  confidence: number;
  status: 'candidate' | 'approved';
  evidenceId?: string;
}

export type ImpactMode = 'related' | 'dependency';
export interface ImpactOptions {mode?: ImpactMode; asOf?: string; maxNodes?: number}
export interface ImpactStep {
  relationId: string; source: string; target: string; type: string;
  from: string; to: string; direction: 'in';
  validFrom: string | null; validTo: string | null; observedAt: string | null;
  evidence: Array<{evidenceId:string;documentId:string;documentVersion:number;contentHash:string}>;
}
export interface ImpactResult {
  root: GraphNode; mode: ImpactMode; direction: 'both' | 'in'; relationTypes: string[]; asOf: string;
  impacted: Array<GraphNode & {depth:number;path:string[];steps?:ImpactStep[]}>;
  edges: GraphEdge[]; truncated: boolean; truncationReasons: string[];
  eligibilityReason?: 'REGISTERED_INSTANCE_REQUIRED';
}

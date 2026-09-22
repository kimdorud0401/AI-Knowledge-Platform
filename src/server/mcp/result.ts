import { id } from '../id.js';

type JsonRecord = Record<string, unknown>;
interface ResultOptions {
  evidence?: unknown[];
  warnings?: string[];
  links?: unknown[];
  status?: string;
  policy?: JsonRecord;
  taskId?: string | null;
}

function evidenceContract(value: unknown): JsonRecord {
  const evidence = value as JsonRecord;
  const documentId = evidence.document_id ?? evidence.documentId;
  const fragmentId = evidence.fragment_id ?? evidence.fragmentId;
  return {
    // Preserve legacy camelCase fields consumed by existing clients while
    // fulfilling the snake_case evidence schema advertised by tools/list.
    ...evidence,
    evidence_id: evidence.evidence_id ?? evidence.evidenceId ?? evidence.id,
    document_id: documentId,
    fragment_id: fragmentId,
    resource_uri: evidence.resource_uri ?? evidence.resourceUri
      ?? (documentId ? `pkp://document/${documentId}${fragmentId ? `/fragment/${fragmentId}` : ''}` : undefined),
  };
}

export function result(summary: string, data: unknown, invocationId: string, options: ResultOptions = {}): JsonRecord {
  return {
    status: options.status || 'succeeded', summary, data,
    evidence: (options.evidence || []).map(evidenceContract),
    warnings: options.warnings || [], links: options.links || [],
    policy: options.policy || { decision: 'allow', evaluation_id: id('pol') },
    invocation_id: invocationId, task_id: options.taskId ?? null,
  };
}

import { AuthorizationService } from './authz.js';
import { getDb } from './db.js';
import { evidenceVisible, statementVisible } from './knowledge-visibility.js';
import { verifiedSourceVersionReadable } from './source-lineage.js';
import type { EffectiveScope } from '../shared/types.js';

type JsonRecord = Record<string, unknown>;

export type TimelineEventType =
  | 'document.version'
  | 'statement.observed'
  | 'statement.superseded'
  | 'workflow.decision'
  | 'approval.requested'
  | 'approval.decision';

export interface TimelineSourceReference {
  resource_type: 'document_version' | 'statement' | 'workflow_run' | 'approval';
  resource_id: string;
  resource_uri?: string;
}

export interface TimelineEvidenceReference {
  evidence_id: string;
  document_id: string;
  fragment_id: string;
  location: string;
  resource_uri: string;
}

export interface TimelineEvent {
  timestamp: string;
  type: TimelineEventType;
  summary: string;
  source_reference: TimelineSourceReference;
  evidence?: TimelineEvidenceReference[];
}

function parseJson(value: unknown, fallback: unknown): unknown {
  if (typeof value !== 'string') return fallback;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return fallback;
  }
}

function stringArray(value: unknown): string[] {
  const parsed = parseJson(value, []);
  return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
}

function referencesEntity(value: unknown, entityId: string): boolean {
  if (value === entityId) return true;
  if (Array.isArray(value)) return value.some((item) => referencesEntity(item, entityId));
  if (!value || typeof value !== 'object') return false;
  return Object.values(value as JsonRecord).some((item) => referencesEntity(item, entityId));
}

function jsonReferencesEntity(value: unknown, entityId: string): boolean {
  return referencesEntity(parseJson(value, null), entityId);
}

function entityVisible(scope: EffectiveScope, row: JsonRecord): boolean {
  const documentId = String(row.type || '').toLocaleLowerCase() === 'document' && row.external_id
    ? String(row.external_id)
    : undefined;
  return AuthorizationService.canRead(scope, {
    tenantId: String(row.tenant_id),
    projectId: row.project_id ? String(row.project_id) : null,
    securityLabel: String(row.security_label || 'internal'),
    status: row.status ? String(row.status) : undefined,
    resourceId: documentId,
    resourceType: documentId ? 'document' : undefined,
  });
}

function documentVisible(scope: EffectiveScope, row: JsonRecord): boolean {
  return AuthorizationService.canRead(scope, {
    tenantId: String(row.tenant_id),
    collectionId: row.collection_id ? String(row.collection_id) : null,
    projectId: row.project_id ? String(row.project_id) : null,
    securityLabel: String(row.security_label || 'internal'),
    status: row.status ? String(row.status) : undefined,
    resourceId: String(row.id),
    resourceType: 'document',
  });
}

function knowledgeRowVisible(scope: EffectiveScope, row: JsonRecord): boolean {
  if (row.evidence_ids_json !== undefined) return statementVisible(scope, row);
  return [...stringArray(row.evidence_ids_json), ...(row.evidence_id ? [String(row.evidence_id)] : [])].every(evidenceId => evidenceVisible(scope, evidenceId)) && AuthorizationService.canRead(scope, {
    tenantId: String(row.tenant_id),
    securityLabel: String(row.security_label || 'internal'),
  });
}

function internalEventVisible(scope: EffectiveScope): boolean {
  return AuthorizationService.canRead(scope, {
    tenantId: scope.tenantId,
    securityLabel: 'internal',
  });
}

function isSuperseded(value: unknown): boolean {
  return value === true || value === 1 || value === '1';
}

function eventTime(value: unknown, fallback: unknown): string {
  return String(value || fallback || '');
}

function sortedEvents(events: TimelineEvent[]): TimelineEvent[] {
  const priority: Record<TimelineEventType, number> = {
    'document.version': 10,
    'statement.observed': 20,
    'statement.superseded': 30,
    'workflow.decision': 40,
    'approval.requested': 50,
    'approval.decision': 60,
  };
  return events.sort((left, right) => {
    const leftTime = Date.parse(left.timestamp);
    const rightTime = Date.parse(right.timestamp);
    const timeOrder = (Number.isFinite(leftTime) ? leftTime : 0) - (Number.isFinite(rightTime) ? rightTime : 0);
    if (timeOrder !== 0) return timeOrder;
    const typeOrder = priority[left.type] - priority[right.type];
    return typeOrder !== 0 ? typeOrder : left.source_reference.resource_id.localeCompare(right.source_reference.resource_id);
  });
}

/**
 * Builds an oldest-to-newest, tenant-scoped timeline. An empty result is also
 * used for a missing or unreadable entity so callers can retain the platform's
 * indistinguishable-not-found behavior.
 */
export function getEntityTimeline(scope: EffectiveScope, entityId: string): TimelineEvent[] {
  const db = getDb();
  const entity = db.prepare('SELECT * FROM entities WHERE tenant_id = ? AND id = ?')
    .get(scope.tenantId, entityId) as JsonRecord | undefined;
  if (!entity || !entityVisible(scope, entity)) return [];

  const statements = (db.prepare('SELECT * FROM statements WHERE tenant_id = ? AND subject_id = ?')
    .all(scope.tenantId, entityId) as JsonRecord[]).filter((row) => knowledgeRowVisible(scope, row));
  const relations = (db.prepare(`SELECT * FROM relations
      WHERE tenant_id = ? AND (source_id = ? OR target_id = ?)`)
    .all(scope.tenantId, entityId, entityId) as JsonRecord[]).filter((row) => knowledgeRowVisible(scope, row));

  const workflowRuns = internalEventVisible(scope)
    ? (db.prepare('SELECT * FROM workflow_runs WHERE tenant_id = ?').all(scope.tenantId) as JsonRecord[])
      .filter((row) => [row.inputs_json, row.step_state_json, row.outputs_json, row.verification_json, row.evidence_refs_json]
        .some((value) => jsonReferencesEntity(value, entityId)))
    : [];
  const approvals = internalEventVisible(scope)
    ? (db.prepare('SELECT * FROM approvals WHERE tenant_id = ?').all(scope.tenantId) as JsonRecord[])
      .filter((row) => [row.action_json, row.diff_json, row.preview_json]
        .some((value) => jsonReferencesEntity(value, entityId)))
    : [];

  const evidenceIds = new Set<string>();
  if (entity.evidence_id) evidenceIds.add(String(entity.evidence_id));
  for (const statement of statements) {
    for (const evidenceId of stringArray(statement.evidence_ids_json)) evidenceIds.add(evidenceId);
  }
  for (const relation of relations) {
    if (relation.evidence_id) evidenceIds.add(String(relation.evidence_id));
  }
  for (const run of workflowRuns) {
    for (const evidenceId of stringArray(run.evidence_refs_json)) evidenceIds.add(evidenceId);
  }

  const evidenceRows = evidenceIds.size
    ? db.prepare(`SELECT e.*, d.collection_id, d.project_id, d.status AS document_status,
          d.security_label AS document_security_label
        FROM evidence e JOIN documents d ON d.tenant_id = e.tenant_id AND d.id = e.document_id
        WHERE e.tenant_id = ? AND e.id IN (${[...evidenceIds].map(() => '?').join(',')})`)
      .all(scope.tenantId, ...evidenceIds) as JsonRecord[]
    : [];
  const visibleEvidence = evidenceRows.filter((row) => evidenceVisible(scope, String(row.id)) && AuthorizationService.canRead(scope, {
    tenantId: String(row.tenant_id),
    collectionId: row.collection_id ? String(row.collection_id) : null,
    projectId: row.project_id ? String(row.project_id) : null,
    securityLabel: String(row.document_security_label || row.security_label || 'internal'),
    status: row.document_status ? String(row.document_status) : undefined,
    resourceId: String(row.document_id),
    resourceType: 'document',
  }));
  const evidenceById = new Map(visibleEvidence.map((row) => [String(row.id), row]));

  const linkedDocumentIds = new Set(visibleEvidence.map((row) => String(row.document_id)));
  const directDocumentId = entity.external_id ? String(entity.external_id) : '';
  const documents = (db.prepare(`SELECT * FROM documents WHERE tenant_id = ?
      AND (project_id = ? OR id = ?${linkedDocumentIds.size
    ? ` OR id IN (${[...linkedDocumentIds].map(() => '?').join(',')})`
    : ''})`)
    .all(scope.tenantId, entityId, directDocumentId, ...linkedDocumentIds) as JsonRecord[])
    .filter((row) => documentVisible(scope, row));
  const documentIds = documents.map((row) => String(row.id));
  const documentsById = new Map(documents.map((row) => [String(row.id), row]));
  const versions = documentIds.length
    ? db.prepare(`SELECT * FROM document_versions WHERE tenant_id = ?
        AND document_id IN (${documentIds.map(() => '?').join(',')})`)
      .all(scope.tenantId, ...documentIds) as JsonRecord[]
    : [];

  const evidenceReferences = (ids: string[]): TimelineEvidenceReference[] => ids
    .map((evidenceId) => evidenceById.get(evidenceId))
    .filter((row): row is JsonRecord => Boolean(row))
    .map((row) => ({
      evidence_id: String(row.id),
      document_id: String(row.document_id),
      fragment_id: String(row.fragment_id),
      location: String(row.location),
      resource_uri: `pkp://document/${String(row.document_id)}/fragment/${String(row.fragment_id)}`,
    }));

  const events: TimelineEvent[] = [];
  for (const version of versions) {
    if (!verifiedSourceVersionReadable(scope, String(version.id), 0, true)) continue;
    const document = documentsById.get(String(version.document_id));
    if (!document) continue;
    const evidence = visibleEvidence
      .filter((row) => String(row.document_id) === String(version.document_id))
      .map((row) => String(row.id));
    const references = evidenceReferences(evidence);
    events.push({
      timestamp: String(version.created_at),
      type: 'document.version',
      summary: `Document ${String(document.title)} changed to version ${String(version.version)}.`,
      source_reference: {
        resource_type: 'document_version',
        resource_id: String(version.id),
        resource_uri: `pkp://document/${String(version.document_id)}`,
      },
      ...(references.length ? { evidence: references } : {}),
    });
  }

  const observedTimestamp = (row: JsonRecord): string => eventTime(row.observed_at, row.created_at);
  for (const statement of statements) {
    const statementEvidenceIds = stringArray(statement.evidence_ids_json);
    const references = evidenceReferences(statementEvidenceIds);
    if (statementEvidenceIds.length > 0 && references.length === 0) continue;
    const base = {
      summary: `Statement observed: ${String(statement.predicate)} - ${String(statement.object_text)}`,
      source_reference: {
        resource_type: 'statement' as const,
        resource_id: String(statement.id),
        resource_uri: `pkp://entity/${entityId}`,
      },
      ...(references.length ? { evidence: references } : {}),
    };
    events.push({ timestamp: observedTimestamp(statement), type: 'statement.observed', ...base });
    if (isSuperseded(statement.superseded)) {
      const successor = statements
        .filter((candidate) => candidate.id !== statement.id && candidate.predicate === statement.predicate
          && Date.parse(observedTimestamp(candidate)) > Date.parse(observedTimestamp(statement)))
        .sort((left, right) => Date.parse(observedTimestamp(left)) - Date.parse(observedTimestamp(right)))[0];
      events.push({
        timestamp: eventTime(statement.superseded_at || successor?.observed_at || statement.valid_to, statement.observed_at || statement.created_at),
        type: 'statement.superseded',
        ...base,
        summary: `Statement superseded: ${String(statement.predicate)} - ${String(statement.object_text)}`,
      });
    }
  }

  for (const run of workflowRuns) {
    const references = evidenceReferences(stringArray(run.evidence_refs_json));
    events.push({
      timestamp: eventTime(run.completed_at || run.verified_at || run.updated_at, run.created_at),
      type: 'workflow.decision',
      summary: `Workflow ${String(run.workflow_id)} decision: ${String(run.status)}.`,
      source_reference: {
        resource_type: 'workflow_run',
        resource_id: String(run.id),
        resource_uri: `pkp://workflow/${String(run.workflow_id)}/${String(run.workflow_version)}`,
      },
      ...(references.length ? { evidence: references } : {}),
    });
  }

  for (const approval of approvals) {
    const sourceReference: TimelineSourceReference = {
      resource_type: 'approval',
      resource_id: String(approval.id),
    };
    events.push({
      timestamp: String(approval.created_at),
      type: 'approval.requested',
      summary: `Approval requested: ${String(approval.summary)}`,
      source_reference: sourceReference,
    });
    if (approval.decided_at) {
      events.push({
        timestamp: String(approval.decided_at),
        type: 'approval.decision',
        summary: `Approval ${String(approval.status)}: ${String(approval.summary)}`,
        source_reference: sourceReference,
      });
    }
  }

  return sortedEvents(events);
}

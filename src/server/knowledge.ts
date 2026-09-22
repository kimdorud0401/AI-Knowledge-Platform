import { getDb, transaction } from './db.js';
import { AuthorizationService } from './authz.js';
import { id, nowIso } from './id.js';
import { emitSubscriptionNotifications } from './subscriptions.js';
import { assertOntologyStatement } from './ontology.js';
import type { EffectiveScope, SecurityLabel } from '../shared/types.js';

export interface StatementInput {
  tenantId: string;
  subjectId?: string;
  sourceRunId?: string;
  artifactIds?: string[];
  predicate: string;
  objectText: string;
  knowledgeType: string;
  knowledgeStatus: string;
  confidence: number;
  evidenceIds: string[];
  securityLabel: SecurityLabel;
  validFrom?: string;
  validTo?: string;
  observedAt?: string;
  valid_from?: string;
  valid_to?: string;
  observed_at?: string;
  superseded?: boolean;
}

export interface StatementQueryOptions {
  subjectId?: string;
  predicate?: string;
  asOf?: string;
}

function normalizedClaim(value: string): string {
  return value.normalize('NFKC').toLocaleLowerCase().replace(/\s+/g, ' ').trim();
}

/** Records a claim and preserves contradictory values as an explicit conflict group. */
export function recordStatement(input: StatementInput): { statementId: string; conflictId?: string } {
  assertOntologyStatement(input.tenantId, {
    subject_id: input.subjectId,
    predicate: input.predicate,
    object_text: input.objectText,
    knowledge_type: input.knowledgeType,
    evidence_ids: input.evidenceIds,
    source_run_id: input.sourceRunId,
    artifact_ids: input.artifactIds || [],
  });
  const statementId = id('stm');
  const createdAt = nowIso();
  const normalizeTime = (value: string): string => new Date(Date.parse(value)).toISOString();
  const rawObservedAt = input.observedAt || input.observed_at || createdAt;
  const rawValidFrom = input.validFrom || input.valid_from || rawObservedAt;
  const rawValidTo = input.validTo || input.valid_to;
  const superseded = input.superseded ? 1 : 0;
  for (const [field, value] of [['validFrom', rawValidFrom], ['validTo', rawValidTo], ['observedAt', rawObservedAt]] as const) {
    if (value && !Number.isFinite(Date.parse(value))) throw new Error(`${field} must be a valid date-time.`);
  }
  if (rawValidTo && Date.parse(rawValidFrom) > Date.parse(rawValidTo)) {
    throw new Error('validFrom must not be later than validTo.');
  }
  const observedAt = normalizeTime(rawObservedAt);
  const validFrom = normalizeTime(rawValidFrom);
  const validTo = rawValidTo ? normalizeTime(rawValidTo) : input.superseded ? observedAt : null;
  return transaction((tx) => {
    tx.prepare(`INSERT INTO statements
      (id, tenant_id, subject_id, source_run_id, artifact_ids_json, predicate, object_text, knowledge_type,
       knowledge_status, confidence, evidence_ids_json, security_label, valid_from, valid_to, observed_at,
       superseded, superseded_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`) 
      .run(statementId, input.tenantId, input.subjectId || null, input.sourceRunId || null,
        JSON.stringify(input.artifactIds || []), input.predicate, input.objectText, input.knowledgeType,
        input.knowledgeStatus, input.confidence, JSON.stringify(input.evidenceIds), input.securityLabel,
        validFrom, validTo, observedAt, superseded, input.superseded ? observedAt : null, createdAt);
    const peers = tx.prepare(`SELECT id, object_text, conflict_id FROM statements
      WHERE tenant_id = ? AND subject_id IS ? AND predicate = ? AND id <> ?`)
      .all(input.tenantId, input.subjectId || null, input.predicate, statementId) as Array<{ id: string; object_text: string; conflict_id: string | null }>;
    let supersededStatementIds: string[] = [];
    if (!input.superseded && peers.length) {
      tx.prepare(`UPDATE statements
        SET superseded = 1, superseded_at = ?, superseded_by = ?,
            valid_to = CASE WHEN valid_to IS NULL OR valid_to > ? THEN ? ELSE valid_to END
        WHERE tenant_id = ? AND subject_id IS ? AND predicate = ? AND superseded = 0 AND id <> ?
          AND COALESCE(observed_at, created_at) <= ? AND (valid_from IS NULL OR valid_from <= ?)`)
        .run(observedAt, statementId, validFrom, validFrom, input.tenantId, input.subjectId || null,
          input.predicate, statementId, observedAt, validFrom);
      supersededStatementIds = (tx.prepare(`SELECT id FROM statements
        WHERE tenant_id = ? AND superseded_by = ? ORDER BY id`)
        .all(input.tenantId, statementId) as Array<{ id: string }>).map((row) => row.id);
    }
    const contradictory = peers.filter((peer) => normalizedClaim(peer.object_text) !== normalizedClaim(input.objectText));
    let conflictId: string | undefined;
    if (contradictory.length) {
      const existingConflictId = contradictory.find((peer) => peer.conflict_id)?.conflict_id;
      conflictId = existingConflictId || id('cnf');
      const statementIds = [...new Set([statementId, ...contradictory.map((peer) => peer.id)])];
      if (existingConflictId) {
        const existing = tx.prepare('SELECT statement_ids_json FROM conflicts WHERE id = ?').get(conflictId) as { statement_ids_json: string };
        const merged = [...new Set([...(JSON.parse(existing.statement_ids_json) as string[]), ...statementIds])];
        tx.prepare('UPDATE conflicts SET statement_ids_json = ?, summary = ? WHERE id = ?')
          .run(JSON.stringify(merged), `${input.predicate}에 서로 다른 ${merged.length}개 Claim이 있습니다.`, conflictId);
      } else {
        tx.prepare(`INSERT INTO conflicts (id, tenant_id, statement_ids_json, status, summary, resolution_hint, created_at)
          VALUES (?, ?, ?, 'open', ?, 'Evidence authority와 유효 기간을 확인해 Owner가 해소하세요.', ?)`) 
          .run(conflictId, input.tenantId, JSON.stringify(statementIds), `${input.predicate}에 서로 다른 ${statementIds.length}개 Claim이 있습니다.`, createdAt);
      }
      tx.prepare(`UPDATE statements SET conflict_id = ? WHERE id IN (${statementIds.map(() => '?').join(',')})`).run(conflictId, ...statementIds);
    }

    if (input.subjectId) {
      const subject = tx.prepare(`SELECT id, name, summary FROM entities WHERE tenant_id = ? AND id = ?`)
        .get(input.tenantId, input.subjectId) as { id: string; name: string; summary: string } | undefined;
      if (subject) {
        const evidence = input.evidenceIds.length
          ? tx.prepare(`SELECT id, document_id, fragment_id FROM evidence WHERE tenant_id = ? AND id = ?`)
            .get(input.tenantId, input.evidenceIds[0]) as { id: string; document_id: string; fragment_id: string } | undefined
          : undefined;
        const referenceType = 'statement';
        const referenceId = statementId;
        const referenceLink = evidence
          ? `pkp://document/${evidence.document_id}/fragment/${evidence.fragment_id}`
          : `pkp://entity/${input.subjectId}`;
        const topicText = `${subject.name} ${subject.summary} ${input.predicate} ${input.objectText}`;
        emitSubscriptionNotifications(tx, {
          tenantId: input.tenantId,
          changeType: 'statement.created',
          targetType: 'entity',
          targetId: input.subjectId,
          referenceType,
          referenceId,
          referenceLink,
          topicText,
          details: { statement_id: statementId, ...(evidence ? { evidence_id: evidence.id } : {}) },
        });
        if (input.superseded || supersededStatementIds.length > 0) {
          emitSubscriptionNotifications(tx, {
            tenantId: input.tenantId,
            changeType: 'statement.superseded',
            targetType: 'entity',
            targetId: input.subjectId,
            referenceType,
            referenceId,
            referenceLink,
            topicText,
            details: {
              statement_id: statementId,
              ...(evidence ? { evidence_id: evidence.id } : {}),
              superseded_statement_ids: input.superseded ? [statementId] : supersededStatementIds,
            },
          });
        }
      }
    }
    return conflictId ? { statementId, conflictId } : { statementId };
  });
}

function statementInWindow(row: Record<string, unknown>, asOf?: string): boolean {
  if (!asOf && Number(row.superseded || 0) !== 0 && !row.valid_to) return false;
  const instant = asOf ? Date.parse(asOf) : Date.now();
  if (!Number.isFinite(instant)) return false;
  const from = row.valid_from ? Date.parse(String(row.valid_from)) : Number.NEGATIVE_INFINITY;
  const to = row.valid_to ? Date.parse(String(row.valid_to)) : Number.POSITIVE_INFINITY;
  return instant >= from && instant <= to;
}

/** Lists visible statements at their factual validity time, independent of when they were observed. */
export function listStatements(scope: EffectiveScope, options: StatementQueryOptions = {}): Record<string, unknown>[] {
  const rows = getDb().prepare('SELECT * FROM statements WHERE tenant_id = ? ORDER BY observed_at DESC, created_at DESC')
    .all(scope.tenantId) as Array<Record<string, unknown>>;
  const subjects = new Map((getDb().prepare('SELECT * FROM entities WHERE tenant_id = ?').all(scope.tenantId) as Array<Record<string, unknown>>)
    .map((row) => [String(row.id), row]));
  return rows
    .filter((row) => !options.subjectId || row.subject_id === options.subjectId)
    .filter((row) => !options.predicate || row.predicate === options.predicate)
    .filter((row) => statementInWindow(row, options.asOf))
    .filter((row) => AuthorizationService.canRead(scope, {
      tenantId: String(row.tenant_id), securityLabel: String(row.security_label),
    }))
    .filter((row) => {
      const subject = row.subject_id ? subjects.get(String(row.subject_id)) : undefined;
      if (!subject) return true;
      const documentId = String(subject.type || '').toLocaleLowerCase() === 'document' && subject.external_id
        ? String(subject.external_id)
        : undefined;
      return AuthorizationService.canRead(scope, {
        tenantId: String(subject.tenant_id),
        projectId: subject.project_id ? String(subject.project_id) : null,
        securityLabel: String(subject.security_label || 'internal'),
        status: subject.status ? String(subject.status) : undefined,
        resourceId: documentId,
        resourceType: documentId ? 'document' : undefined,
      });
    })
    .map((row) => ({
      ...row,
      evidence_ids: JSON.parse(String(row.evidence_ids_json || '[]')) as unknown,
      artifact_ids: JSON.parse(String(row.artifact_ids_json || '[]')) as unknown,
      superseded: Boolean(row.superseded),
      evidence_ids_json: undefined,
      artifact_ids_json: undefined,
    }));
}

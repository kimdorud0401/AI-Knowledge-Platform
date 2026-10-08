import { appendAudit } from './audit.js';
import { getDb } from './db.js';
import { id, nowIso } from './id.js';
import { recordStatement } from './knowledge.js';
import type { SecurityLabel } from '../shared/types.js';
import type { EffectiveScope } from '../shared/types.js';
import { AuthorizationService } from './authz.js';
import { evidenceVisible, entityVisible, relationVisible } from './knowledge-visibility.js';

/** Review access follows the current target ACL. Answer reports remain private to their author. */
export function feedbackVisible(scope: EffectiveScope, row: FeedbackRecord): boolean {
  if (!AuthorizationService.canRead(scope, { tenantId: row.tenant_id, securityLabel: row.security_label })) return false;
  if (row.target_type === 'answer') return row.principal_id === scope.principalId;
  if (row.target_type === 'evidence') return evidenceVisible(scope, row.target_id);
  const table = row.target_type === 'entity' ? 'entities' : 'relations';
  const target = getDb().prepare(`SELECT * FROM ${table} WHERE tenant_id=? AND id=?`).get(scope.tenantId, row.target_id);
  return Boolean(target && (row.target_type === 'entity' ? entityVisible(scope, target) : relationVisible(scope, target)));
}

export const feedbackTargetTypes = ['answer', 'evidence', 'entity', 'relation'] as const;
export const feedbackCategories = [
  'wrong-answer',
  'wrong-evidence',
  'wrong-entity',
  'wrong-relation',
  'outdated',
] as const;
export const feedbackStatuses = ['open', 'triaged', 'resolved'] as const;

export type FeedbackTargetType = (typeof feedbackTargetTypes)[number];
export type FeedbackCategory = (typeof feedbackCategories)[number];
export type FeedbackStatus = (typeof feedbackStatuses)[number];

export interface FeedbackTargetMetadata {
  securityLabel: SecurityLabel;
  /** Entity to attach the proposed correction to, when the target resolves to one. */
  subjectId?: string;
}

export type FeedbackTargetResolver = (
  targetType: FeedbackTargetType,
  targetId: string,
) => FeedbackTargetMetadata | null | undefined;

export interface CreateFeedbackInput {
  tenantId: string;
  principalId: string;
  correlationId: string;
  targetType: string;
  targetId: string;
  category: string;
  comment: string;
  /** Supply metadata already checked against the caller's effective scope. */
  target?: FeedbackTargetMetadata;
  /** Alternatively, resolve the target and return null when it is absent or not visible. */
  resolveTarget?: FeedbackTargetResolver;
}

export interface UpdateFeedbackStatusInput {
  tenantId: string;
  feedbackId: string;
  principalId: string;
  correlationId: string;
  status: string;
}

export interface FeedbackRecord {
  id: string;
  tenant_id: string;
  principal_id: string;
  target_type: FeedbackTargetType;
  target_id: string;
  category: FeedbackCategory;
  comment: string;
  status: FeedbackStatus;
  correction_statement_id: string | null;
  security_label: SecurityLabel;
  created_at: string;
  updated_at: string;
}

interface FeedbackRow extends FeedbackRecord {}

export class FeedbackError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'FeedbackError';
  }
}

function allowedValue<T extends string>(values: readonly T[], value: string): value is T {
  return (values as readonly string[]).includes(value);
}

function feedbackById(tenantId: string, feedbackId: string): FeedbackRecord | undefined {
  return getDb().prepare('SELECT * FROM feedback WHERE tenant_id = ? AND id = ?')
    .get(tenantId, feedbackId) as FeedbackRow | undefined;
}

/**
 * Persists user feedback and records its proposed factual correction as a candidate statement.
 * Target metadata must already reflect the caller's visibility decision.
 */
export function createFeedback(input: CreateFeedbackInput): FeedbackRecord {
  const targetType = input.targetType.trim();
  const targetId = input.targetId.trim();
  const category = input.category.trim();
  const comment = input.comment.trim();
  if (!allowedValue(feedbackTargetTypes, targetType)) {
    throw new FeedbackError(400, 'FEEDBACK_TARGET_TYPE_INVALID',
      `target_type must be one of: ${feedbackTargetTypes.join(', ')}.`);
  }
  if (!targetId) {
    throw new FeedbackError(400, 'FEEDBACK_TARGET_ID_REQUIRED', 'target_id is required.');
  }
  if (!allowedValue(feedbackCategories, category)) {
    throw new FeedbackError(400, 'FEEDBACK_CATEGORY_INVALID',
      `category must be one of: ${feedbackCategories.join(', ')}.`);
  }
  if (!comment) {
    throw new FeedbackError(400, 'FEEDBACK_COMMENT_REQUIRED', 'comment is required.');
  }

  const target = input.target ?? input.resolveTarget?.(targetType, targetId);
  if (!target) {
    throw new FeedbackError(404, 'FEEDBACK_TARGET_NOT_FOUND', 'The feedback target was not found.');
  }

  const db = getDb();
  const feedbackId = id('fbk');
  const createdAt = nowIso();
  db.prepare(`INSERT INTO feedback
    (id, tenant_id, principal_id, target_type, target_id, category, comment, status,
     correction_statement_id, security_label, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'open', NULL, ?, ?, ?)`) 
    .run(feedbackId, input.tenantId, input.principalId, targetType, targetId, category, comment,
      target.securityLabel, createdAt, createdAt);

  let correctionStatementId: string | undefined;
  try {
    const correction = recordStatement({
      tenantId: input.tenantId,
      subjectId: target.subjectId || (targetType === 'entity' ? targetId : undefined),
      sourceRunId: feedbackId,
      artifactIds: [feedbackId],
      // A per-feedback predicate prevents a candidate report from superseding unrelated knowledge.
      predicate: `feedback.correction.${feedbackId}`,
      objectText: comment,
      knowledgeType: 'Correction',
      knowledgeStatus: 'candidate',
      confidence: 0.5,
      evidenceIds: [],
      securityLabel: target.securityLabel,
    });
    correctionStatementId = correction.statementId;
    const updatedAt = nowIso();
    db.prepare(`UPDATE feedback SET correction_statement_id = ?, updated_at = ?
      WHERE tenant_id = ? AND id = ?`)
      .run(correctionStatementId, updatedAt, input.tenantId, feedbackId);
  } catch (error) {
    if (correctionStatementId) {
      db.prepare('DELETE FROM statements WHERE tenant_id = ? AND id = ?')
        .run(input.tenantId, correctionStatementId);
    }
    db.prepare('DELETE FROM feedback WHERE tenant_id = ? AND id = ?')
      .run(input.tenantId, feedbackId);
    throw error;
  }

  appendAudit({
    tenantId: input.tenantId,
    principalId: input.principalId,
    action: 'feedback.create',
    resourceType: 'feedback',
    resourceId: feedbackId,
    correlationId: input.correlationId,
    details: {
      target_type: targetType,
      target_id: targetId,
      category,
      correction_statement_id: correctionStatementId,
    },
  });
  return feedbackById(input.tenantId, feedbackId)!;
}

export function listFeedback(tenantId: string, status?: string): FeedbackRecord[] {
  if (status !== undefined && !allowedValue(feedbackStatuses, status)) {
    throw new FeedbackError(400, 'FEEDBACK_STATUS_INVALID',
      `status must be one of: ${feedbackStatuses.join(', ')}.`);
  }
  return (status === undefined
    ? getDb().prepare('SELECT * FROM feedback WHERE tenant_id = ? ORDER BY created_at DESC').all(tenantId)
    : getDb().prepare('SELECT * FROM feedback WHERE tenant_id = ? AND status = ? ORDER BY created_at DESC')
      .all(tenantId, status)) as unknown as FeedbackRow[];
}

export function updateFeedbackStatus(input: UpdateFeedbackStatusInput): FeedbackRecord {
  const nextStatus = input.status.trim();
  if (!allowedValue(feedbackStatuses, nextStatus)) {
    throw new FeedbackError(400, 'FEEDBACK_STATUS_INVALID',
      `status must be one of: ${feedbackStatuses.join(', ')}.`);
  }
  const existing = feedbackById(input.tenantId, input.feedbackId);
  if (!existing) {
    throw new FeedbackError(404, 'FEEDBACK_NOT_FOUND', 'The feedback item was not found.');
  }
  const updatedAt = nowIso();
  getDb().prepare('UPDATE feedback SET status = ?, updated_at = ? WHERE tenant_id = ? AND id = ?')
    .run(nextStatus, updatedAt, input.tenantId, input.feedbackId);
  appendAudit({
    tenantId: input.tenantId,
    principalId: input.principalId,
    action: 'feedback.status.update',
    resourceType: 'feedback',
    resourceId: input.feedbackId,
    correlationId: input.correlationId,
    details: { previous_status: existing.status, status: nextStatus },
  });
  return feedbackById(input.tenantId, input.feedbackId)!;
}

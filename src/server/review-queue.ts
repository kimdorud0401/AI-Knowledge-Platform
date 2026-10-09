import { getDb, transaction } from './db.js';
import { AuthorizationService } from './authz.js';
import { appendAudit } from './audit.js';
import { feedbackVisible, updateFeedbackStatus } from './feedback.js';
import { evidenceVisible, evidenceReadableForReview, materializedPageVisible } from './knowledge-visibility.js';
import { id, nowIso, sha256 } from './id.js';
import { decryptTenantSecret, encryptTenantSecret } from './enterprise.js';
import { isTenantEncryptedField } from './crypto.js';
import { getKnowledgeChange, KnowledgeChangeError } from './knowledge-changes.js';
import { knowledgeChangeReviewContext } from './knowledge-change-review.js';
import { createTask } from './task-runtime.js';
import type { EffectiveScope, Principal } from '../shared/types.js';

type Row = Record<string, any>;
export type ReviewKind = 'feedback' | 'gap' | 'stale' | 'change';
type Kind = ReviewKind;
const tables: Record<Kind, string> = { feedback: 'feedback', gap: 'knowledge_gaps', stale: 'materialized_pages', change: 'knowledge_changes' };
export class ReviewQueueError extends Error {
  constructor(public readonly code: string, message: string, public readonly status = 400) { super(message); }
}
export const canReviewKnowledge = (principal: Principal) => !principal.agent && principal.roles.some((role) => ['knowledge-curator','knowledge-admin','admin','platform-admin'].includes(role));
const revision = (row: Row) => sha256(JSON.stringify(row));
function readItem(principal: Principal, scope: EffectiveScope, kind: Kind, itemId: string): Row {
  if (!Object.hasOwn(tables, kind)) throw new ReviewQueueError('INVALID_ARGUMENT', '검토 항목 유형을 확인하세요.');
  const row = getDb().prepare(`SELECT * FROM ${tables[kind]} WHERE tenant_id=? AND id=?`).get(scope.tenantId, itemId) as Row | undefined;
  if (kind === 'change' && row?.status === 'held' && canReviewKnowledge(principal)
    && !getDb().prepare('SELECT 1 FROM knowledge_change_rechecks WHERE tenant_id=? AND task_id=?').get(scope.tenantId, row.task_id || '')) {
    try { getKnowledgeChange(principal, scope, itemId); return row; }
    catch (error) { if (!(error instanceof KnowledgeChangeError && error.status === 404)) throw error; }
  }
  const allowed = row && (kind === 'gap' ? row.principal_id === scope.principalId
    : kind === 'feedback' ? canReviewKnowledge(principal) && feedbackVisible(scope, row as any)
    : kind === 'stale' && canReviewKnowledge(principal) && ['wiki','faq'].includes(row.page_type) && row.status !== 'deleted'
      && AuthorizationService.canRead(scope, { tenantId: scope.tenantId, securityLabel: row.security_label })
      && (JSON.parse(row.evidence_ids_json || '[]') as string[]).every((entry) => evidenceReadableForReview(scope, entry)));
  if (!allowed) throw new ReviewQueueError('RESOURCE_NOT_FOUND', '검토 항목을 찾을 수 없습니다.', 404);
  return row;
}
function latestResolution(scope: EffectiveScope, kind: Kind, row: Row, itemRevision: string): Row | undefined {
  const result = getDb().prepare('SELECT * FROM review_resolutions WHERE tenant_id=? AND item_type=? AND item_id=? AND item_revision=? ORDER BY created_at DESC,id DESC LIMIT 1')
    .get(scope.tenantId, kind, row.id, itemRevision) as Row | undefined;
  if (kind === 'stale' && result?.decision === 'resolved') {
    const replacement = getDb().prepare('SELECT * FROM materialized_pages WHERE tenant_id=? AND id=?').get(scope.tenantId, result.replacement_id);
    if (!replacement || !materializedPageVisible(scope, replacement)) return;
  }
  return result;
}
function reviewState(principal: Principal, scope: EffectiveScope, kind: Kind, row: Row) {
  const change = kind === 'change' ? knowledgeChangeReviewContext(principal, scope, row) : null;
  const version = change?.revision || revision(row), resolution = latestResolution(scope, kind, row, version);
  return { change, version, resolution, revision: sha256(JSON.stringify([version, resolution?.id || null])) };
}
const reviewRevision = (principal: Principal, scope: EffectiveScope, kind: Kind, row: Row) => reviewState(principal, scope, kind, row).revision;
function serialize(principal: Principal, scope: EffectiveScope, kind: Kind, row: Row): Row {
  const current = reviewState(principal, scope, kind, row), resolution = current.resolution;
  if (kind === 'change') {
    const state = current.change!;
    return { id: row.id, type: kind, revision: current.revision,
      title: state.change.proposal.entity?.name || state.change.proposal.title || state.change.proposal.claims[0]?.text || '보류된 지식 변경',
      description: '주장과 양쪽 근거를 확인하세요. 재검증을 통과하면 자동 반영되며, 검토 종료만으로 지식이 반영되지는 않습니다.',
      status: resolution?.decision || (state.applied ? 'resolved' : state.active ? 'triaged' : 'open'),
      created_at: row.created_at, updated_at: row.updated_at, target_type: row.target_type, target_id: row.target_id,
      documents: [], change: state.change, recheck: state.recheck, can_recheck: !state.active && !state.applied,
      automatically_resolved: !resolution && state.applied,
      resolution: resolution ? { reason: resolution.reason, reviewed_at: resolution.created_at, reviewed_by: resolution.principal_id } : null };
  }
  const evidenceIds = kind === 'stale' ? JSON.parse(row.evidence_ids_json) as string[] : kind === 'feedback' && row.target_type === 'evidence' ? [row.target_id] : [];
  const documents = [...new Set(evidenceIds.map((entry) => getDb().prepare('SELECT document_id FROM evidence WHERE tenant_id=? AND id=?').get(scope.tenantId, entry)?.document_id).filter(Boolean))]
    .map((documentId) => getDb().prepare("SELECT id,title,current_version,status<>'deleted' AS available FROM documents WHERE tenant_id=? AND id=?").get(scope.tenantId, String(documentId)))
    .filter(Boolean).map((document) => ({ ...document, available: Boolean(document!.available) }));
  return { id: row.id, type: kind, revision: current.revision, title: kind === 'stale' ? row.title : kind === 'gap' ? row.question : row.comment,
    description: kind === 'stale' ? '원문 변경이나 출처 재검토로 기존 지식의 유효성을 다시 확인해야 합니다.' : kind === 'gap' ? row.missing : row.category,
    status: kind === 'stale' ? resolution?.decision || 'open' : row.status, created_at: row.created_at, updated_at: row.updated_at || row.created_at,
    target_type: kind === 'stale' ? row.page_type : row.target_type, target_id: kind === 'stale' ? row.id : row.target_id,
    documents, resolution: resolution ? { reason: resolution.reason, replacement_id: resolution.replacement_id, reviewed_at: resolution.created_at, reviewed_by: resolution.principal_id } : null };
}
export function listReviewItems(principal: Principal, scope: EffectiveScope, options: { type?: string; status?: string; limit?: number; cursor?: string }): Row {
  const kind = options.type || 'all', status = options.status || 'open', limit = options.limit ?? 20;
  if (!['all','feedback','gap','stale','change'].includes(kind) || !['all','open','triaged','resolved'].includes(status) || !Number.isInteger(limit) || limit < 1 || limit > 100) throw new ReviewQueueError('INVALID_ARGUMENT', '검토함 조회 조건을 확인하세요.');
  const fingerprint = sha256(JSON.stringify([scope.aclFingerprint, kind, status, canReviewKnowledge(principal)]));
  let cursor: { at: string; id: string; kind: string } | undefined;
  if (options.cursor) {
    try {
      if (options.cursor.length > 2048 || !isTenantEncryptedField(options.cursor)) throw new Error();
      const value = JSON.parse(decryptTenantSecret(scope.tenantId, options.cursor)!);
      if (value.purpose !== 'review-queue-cursor' || value.fingerprint !== fingerprint || typeof value.at !== 'string' || typeof value.id !== 'string' || !Object.hasOwn(tables, value.kind)) throw new Error();
      cursor = value;
    } catch { throw new ReviewQueueError('CURSOR_INVALID', '검토함 조회 범위가 바뀌었습니다. 처음부터 조회하세요.'); }
  }
  const queries: string[] = [], args: any[] = [];
  for (const [type, table] of Object.entries(tables)) {
    if (kind !== 'all' && kind !== type || type !== 'gap' && !canReviewKnowledge(principal)) continue;
    queries.push(`SELECT '${type}' AS kind,id,created_at FROM ${table} WHERE tenant_id=?${type === 'gap' ? ' AND principal_id=?' : type === 'stale' ? " AND stale=1 AND status<>'deleted' AND page_type IN ('wiki','faq')"
      : type === 'change' ? " AND status='held' AND NOT EXISTS (SELECT 1 FROM knowledge_change_rechecks r WHERE r.tenant_id=knowledge_changes.tenant_id AND r.task_id=knowledge_changes.task_id)" : ''}`);
    args.push(scope.tenantId, ...(type === 'gap' ? [scope.principalId] : []));
  }
  if (!queries.length) return { items: [], cursor: null, can_review: canReviewKnowledge(principal) };
  const where = cursor ? 'WHERE created_at<? OR (created_at=? AND (id<? OR (id=? AND kind<?)))' : '';
  const candidates = getDb().prepare(`SELECT * FROM (${queries.join(' UNION ALL ')}) ${where} ORDER BY created_at DESC,id DESC,kind DESC LIMIT 501`)
    .all(...args, ...(cursor ? [cursor.at,cursor.at,cursor.id,cursor.id,cursor.kind] : [])) as Row[];
  const items: Row[] = [];
  let last: Row | undefined, scanned = 0;
  for (const candidate of candidates.slice(0,500)) {
    last = candidate; scanned++;
    try {
      const row = readItem(principal, scope, candidate.kind, candidate.id), item = serialize(principal, scope, candidate.kind, row);
      if (status === 'all' || item.status === status) items.push(item);
    } catch (error) { if (!(error instanceof ReviewQueueError && error.status === 404)) throw error; }
    if (items.length === limit) break;
  }
  return { items, can_review: canReviewKnowledge(principal), cursor: candidates.length > scanned && last
    ? encryptTenantSecret(scope.tenantId, JSON.stringify({ purpose: 'review-queue-cursor', at: last.created_at, id: last.id, kind: last.kind, fingerprint })).ciphertext : null };
}
export function getReviewItem(principal: Principal, scope: EffectiveScope, kind: Kind, itemId: string): Row {
  return serialize(principal, scope, kind, readItem(principal, scope, kind, itemId));
}

/** Persist the task and its review link together before acknowledging a retryable request. */
export function recheckReviewChange(principal: Principal, scope: EffectiveScope, itemId: string, input: unknown): Row {
  if (!canReviewKnowledge(principal)) throw new ReviewQueueError('CURATOR_REQUIRED', '재검증은 지식 검토 권한이 있는 사용자 계정에서 요청하세요.', 403);
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new ReviewQueueError('INVALID_ARGUMENT', '재검증 요청을 확인하세요.');
  const request = input as Row;
  if (Object.keys(request).some(key => !['revision','request_key'].includes(key)) || typeof request.revision !== 'string'
    || typeof request.request_key !== 'string' || !/^[\w.:-]{8,128}$/u.test(request.request_key)) throw new ReviewQueueError('INVALID_ARGUMENT', '검토 버전과 재시도에 사용할 요청 키를 입력하세요.');
  return transaction(db => {
    const row = readItem(principal, scope, 'change', itemId);
    const existing = db.prepare('SELECT * FROM knowledge_change_rechecks WHERE tenant_id=? AND principal_id=? AND request_key=?')
      .get(scope.tenantId, scope.principalId, request.request_key) as Row | undefined;
    if (existing) {
      if (existing.change_id !== itemId || existing.review_revision !== request.revision) throw new ReviewQueueError('IDEMPOTENCY_CONFLICT', '같은 요청 키로 다른 검토를 제출할 수 없습니다.', 409);
      return { task_id: existing.task_id, item: serialize(principal, scope, 'change', row) };
    }
    if (reviewRevision(principal, scope, 'change', row) !== request.revision) throw new ReviewQueueError('REVISION_CONFLICT', '검토 항목이 변경되었습니다. 최신 내용을 확인하세요.', 409);
    const state = knowledgeChangeReviewContext(principal, scope, row);
    if (state.active) throw new ReviewQueueError('RECHECK_IN_PROGRESS', '이미 재검증 중입니다. 진행 중인 작업의 결과를 확인하세요.', 409);
    if (state.applied) throw new ReviewQueueError('RECHECK_ALREADY_APPLIED', '재검증 결과가 이미 자동 반영되었습니다.', 409);
    const key = `review-recheck:${sha256(JSON.stringify([scope.tenantId, scope.principalId, itemId, request.request_key]))}`;
    const task = createTask(principal, scope, { tool: 'knowledge.propose_change', args: { ...state.change.proposal, request_key: key },
      sessionId: null, replayPolicy: 'verified', requestKey: key });
    db.prepare('INSERT INTO knowledge_change_rechecks (tenant_id,change_id,task_id,principal_id,request_key,review_revision,created_at) VALUES (?,?,?,?,?,?,?)')
      .run(scope.tenantId, itemId, task.task_id, scope.principalId, request.request_key, request.revision, nowIso());
    appendAudit({ tenantId: scope.tenantId, principalId: scope.principalId, action: 'knowledge.review.recheck', resourceType: 'knowledge_change', resourceId: itemId,
      correlationId: task.task_id, details: { review_revision: request.revision, task_id: task.task_id } });
    return { task_id: task.task_id, item: serialize(principal, scope, 'change', row) };
  });
}

export function reviewItem(principal: Principal, scope: EffectiveScope, kind: Kind, itemId: string, input: unknown): Row {
  if (principal.agent) throw new ReviewQueueError('CURATOR_REQUIRED', '검토 결정은 사용자 계정에서 수행하세요.', 403);
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new ReviewQueueError('INVALID_ARGUMENT', '검토 내용을 확인하세요.');
  const request = input as Row;
  if (Object.keys(request).some((key) => !['revision','status','reason','replacement_id'].includes(key)) || typeof request.revision !== 'string'
    || !['open','triaged','resolved'].includes(request.status) || typeof request.reason !== 'string' || request.reason.trim().length < 5 || request.reason.length > 4000
    || request.replacement_id !== undefined && typeof request.replacement_id !== 'string') throw new ReviewQueueError('INVALID_ARGUMENT', '검토 상태와 판단 근거(5~4,000자)를 입력하세요.');
  return transaction((db) => {
    const row = readItem(principal, scope, kind, itemId);
    if (reviewRevision(principal, scope, kind, row) !== request.revision) throw new ReviewQueueError('REVISION_CONFLICT', '검토 항목이 변경되었습니다. 최신 내용을 확인하세요.', 409);
    if (kind === 'change') {
      if (request.replacement_id !== undefined) throw new ReviewQueueError('INVALID_ARGUMENT', '지식 변경의 반영 결과는 재검증 작업으로만 연결됩니다.');
      if (knowledgeChangeReviewContext(principal, scope, row).active) throw new ReviewQueueError('RECHECK_IN_PROGRESS', '진행 중인 재검증 결과를 확인한 뒤 검토 상태를 저장하세요.', 409);
    }
    if (kind === 'stale' && request.status === 'resolved') {
      const replacement = request.replacement_id && db.prepare('SELECT * FROM materialized_pages WHERE tenant_id=? AND id=?').get(scope.tenantId, request.replacement_id) as Row | undefined;
      if (!replacement || replacement.id === row.id || !['wiki','faq'].includes(replacement.page_type) || !materializedPageVisible(scope, replacement)) {
        throw new ReviewQueueError('CURRENT_REPLACEMENT_REQUIRED', '근거가 유효한 대체 Wiki 또는 FAQ를 연결하세요. 기존 지식은 계속 재검토 상태로 보존됩니다.', 409);
      }
    }
    if (kind === 'feedback') updateFeedbackStatus({ tenantId: scope.tenantId, feedbackId: itemId, principalId: scope.principalId, correlationId: itemId, status: request.status });
    else if (kind === 'gap') db.prepare('UPDATE knowledge_gaps SET status=? WHERE tenant_id=? AND principal_id=? AND id=?').run(request.status, scope.tenantId, scope.principalId, itemId);
    const updated = readItem(principal, scope, kind, itemId), resolutionId = id('review');
    db.prepare('INSERT INTO review_resolutions (id,tenant_id,item_type,item_id,item_revision,decision,reason,replacement_id,principal_id,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run(resolutionId, scope.tenantId, kind, itemId, reviewState(principal, scope, kind, updated).version, request.status, request.reason.trim(), kind === 'stale' && request.status === 'resolved' ? request.replacement_id : null, scope.principalId, nowIso());
    appendAudit({ tenantId: scope.tenantId, principalId: scope.principalId, action: 'knowledge.review', resourceType: kind, resourceId: itemId, correlationId: resolutionId,
      details: { previous_revision: request.revision, status: request.status, reason: request.reason.trim(), replacement_id: request.replacement_id || null } });
    return serialize(principal, scope, kind, updated);
  });
}

import { getDb, transaction } from './db.js';
import { AuthorizationService } from './authz.js';
import { appendAudit } from './audit.js';
import { feedbackVisible, updateFeedbackStatus } from './feedback.js';
import { evidenceVisible, materializedPageVisible } from './knowledge-visibility.js';
import { id, nowIso, sha256 } from './id.js';
import { decryptTenantSecret, encryptTenantSecret } from './enterprise.js';
import { isTenantEncryptedField } from './crypto.js';
import type { EffectiveScope, Principal } from '../shared/types.js';

type Row = Record<string, any>;
type Kind = 'feedback' | 'gap' | 'stale';
const tables: Record<Kind, string> = { feedback: 'feedback', gap: 'knowledge_gaps', stale: 'materialized_pages' };
export class ReviewQueueError extends Error {
  constructor(public readonly code: string, message: string, public readonly status = 400) { super(message); }
}
export const canReviewKnowledge = (principal: Principal) => !principal.agent && principal.roles.some((role) => ['knowledge-curator','knowledge-admin','admin','platform-admin'].includes(role));
const revision = (row: Row) => sha256(JSON.stringify(row));
function sourceReadableForReview(scope: EffectiveScope, evidenceId: string): boolean {
  const source = getDb().prepare(`SELECT d.*,e.security_label AS evidence_label,f.security_label AS fragment_label FROM evidence e
    JOIN fragments f ON f.tenant_id=e.tenant_id AND f.id=e.fragment_id JOIN documents d ON d.tenant_id=e.tenant_id AND d.id=e.document_id
    WHERE e.tenant_id=? AND e.id=?`).get(scope.tenantId, evidenceId) as Row | undefined;
  return Boolean(source && AuthorizationService.canRead(scope, { tenantId: scope.tenantId, collectionId: source.collection_id, projectId: source.project_id,
    securityLabel: source.security_label, resourceType: 'document', resourceId: source.id }) && [source.evidence_label,source.fragment_label]
      .every((label) => AuthorizationService.canRead(scope, { tenantId: scope.tenantId, securityLabel: label })));
}
function readItem(principal: Principal, scope: EffectiveScope, kind: Kind, itemId: string): Row {
  if (!Object.hasOwn(tables, kind)) throw new ReviewQueueError('INVALID_ARGUMENT', '검토 항목 유형을 확인하세요.');
  const row = getDb().prepare(`SELECT * FROM ${tables[kind]} WHERE tenant_id=? AND id=?`).get(scope.tenantId, itemId) as Row | undefined;
  const allowed = row && (kind === 'gap' ? row.principal_id === scope.principalId
    : kind === 'feedback' ? canReviewKnowledge(principal) && feedbackVisible(scope, row as any)
    : canReviewKnowledge(principal) && ['wiki','faq'].includes(row.page_type) && row.status !== 'deleted'
      && AuthorizationService.canRead(scope, { tenantId: scope.tenantId, securityLabel: row.security_label })
      && (JSON.parse(row.evidence_ids_json || '[]') as string[]).every((entry) => sourceReadableForReview(scope, entry)));
  if (!allowed) throw new ReviewQueueError('RESOURCE_NOT_FOUND', '검토 항목을 찾을 수 없습니다.', 404);
  return row;
}
function latestResolution(scope: EffectiveScope, kind: Kind, row: Row): Row | undefined {
  const result = getDb().prepare('SELECT * FROM review_resolutions WHERE tenant_id=? AND item_type=? AND item_id=? AND item_revision=? ORDER BY created_at DESC,id DESC LIMIT 1')
    .get(scope.tenantId, kind, row.id, revision(row)) as Row | undefined;
  if (kind === 'stale' && result?.decision === 'resolved') {
    const replacement = getDb().prepare('SELECT * FROM materialized_pages WHERE tenant_id=? AND id=?').get(scope.tenantId, result.replacement_id);
    if (!replacement || !materializedPageVisible(scope, replacement)) return;
  }
  return result;
}
const reviewRevision = (scope: EffectiveScope, kind: Kind, row: Row) => sha256(JSON.stringify([revision(row), latestResolution(scope, kind, row)?.id || null]));
function serialize(scope: EffectiveScope, kind: Kind, row: Row): Row {
  const resolution = latestResolution(scope, kind, row);
  const evidenceIds = kind === 'stale' ? JSON.parse(row.evidence_ids_json) as string[] : kind === 'feedback' && row.target_type === 'evidence' ? [row.target_id] : [];
  const documents = [...new Set(evidenceIds.map((entry) => getDb().prepare('SELECT document_id FROM evidence WHERE tenant_id=? AND id=?').get(scope.tenantId, entry)?.document_id).filter(Boolean))]
    .map((documentId) => getDb().prepare("SELECT id,title,current_version,status<>'deleted' AS available FROM documents WHERE tenant_id=? AND id=?").get(scope.tenantId, String(documentId)))
    .filter(Boolean).map((document) => ({ ...document, available: Boolean(document!.available) }));
  return { id: row.id, type: kind, revision: reviewRevision(scope, kind, row), title: kind === 'stale' ? row.title : kind === 'gap' ? row.question : row.comment,
    description: kind === 'stale' ? '원문 변경이나 출처 재검토로 기존 지식의 유효성을 다시 확인해야 합니다.' : kind === 'gap' ? row.missing : row.category,
    status: kind === 'stale' ? resolution?.decision || 'open' : row.status, created_at: row.created_at, updated_at: row.updated_at || row.created_at,
    target_type: kind === 'stale' ? row.page_type : row.target_type, target_id: kind === 'stale' ? row.id : row.target_id,
    documents, resolution: resolution ? { reason: resolution.reason, replacement_id: resolution.replacement_id, reviewed_at: resolution.created_at, reviewed_by: resolution.principal_id } : null };
}
export function listReviewItems(principal: Principal, scope: EffectiveScope, options: { type?: string; status?: string; limit?: number; cursor?: string }): Row {
  const kind = options.type || 'all', status = options.status || 'open', limit = options.limit ?? 20;
  if (!['all','feedback','gap','stale'].includes(kind) || !['all','open','triaged','resolved'].includes(status) || !Number.isInteger(limit) || limit < 1 || limit > 100) throw new ReviewQueueError('INVALID_ARGUMENT', '검토함 조회 조건을 확인하세요.');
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
    queries.push(`SELECT '${type}' AS kind,id,created_at FROM ${table} WHERE tenant_id=?${type === 'gap' ? ' AND principal_id=?' : type === 'stale' ? " AND stale=1 AND status<>'deleted' AND page_type IN ('wiki','faq')" : ''}`);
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
      const row = readItem(principal, scope, candidate.kind, candidate.id), item = serialize(scope, candidate.kind, row);
      if (status === 'all' || item.status === status) items.push(item);
    } catch (error) { if (!(error instanceof ReviewQueueError && error.status === 404)) throw error; }
    if (items.length === limit) break;
  }
  return { items, can_review: canReviewKnowledge(principal), cursor: candidates.length > scanned && last
    ? encryptTenantSecret(scope.tenantId, JSON.stringify({ purpose: 'review-queue-cursor', at: last.created_at, id: last.id, kind: last.kind, fingerprint })).ciphertext : null };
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
    if (reviewRevision(scope, kind, row) !== request.revision) throw new ReviewQueueError('REVISION_CONFLICT', '검토 항목이 변경되었습니다. 최신 내용을 확인하세요.', 409);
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
      .run(resolutionId, scope.tenantId, kind, itemId, revision(updated), request.status, request.reason.trim(), kind === 'stale' && request.status === 'resolved' ? request.replacement_id : null, scope.principalId, nowIso());
    appendAudit({ tenantId: scope.tenantId, principalId: scope.principalId, action: 'knowledge.review', resourceType: kind, resourceId: itemId, correlationId: resolutionId,
      details: { previous_revision: request.revision, status: request.status, reason: request.reason.trim(), replacement_id: request.replacement_id || null } });
    return serialize(scope, kind, updated);
  });
}

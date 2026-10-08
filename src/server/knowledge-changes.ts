import type { EffectiveScope, Principal } from '../shared/types.js';
import { assertAgentActive } from './agent-auth.js';
import { appendAudit } from './audit.js';
import { AuthorizationService } from './authz.js';
import { getDb, transaction } from './db.js';
import { factVerifier, parseProposedClaims, verifyProposedClaims, type FactVerification, type ProposedClaim } from './fact-verifier.js';
import { id, nowIso, sha256 } from './id.js';
import { evidenceVisible, materializedPageEvidenceAvailable } from './knowledge-visibility.js';
import { quotaService } from './quota.js';
import { invalidateSearchCache } from './search.js';
import { syncKnowledgePacksForEvidence } from './automatic-knowledge.js';
import { assertTaskActive, currentTaskId, TaskRuntimeError } from './task-control.js';
import { decryptTenantSecret, encryptTenantSecret } from './enterprise.js';
import { isTenantEncryptedField } from './crypto.js';
import { config } from './config.js';
import { getActiveLocalAccount } from './local-auth.js';

type Row = Record<string, any>;
type Proposal = { target_type: 'wiki' | 'faq'; target_id?: string; base_revision?: string; title?: string; claims: ProposedClaim[]; as_of?: string; request_key: string };
const inFlight = new Map<string, Promise<Row>>();
export class KnowledgeChangeError extends Error {
  constructor(public readonly code: string, message: string, public readonly status = 400) { super(message); }
}
export const knowledgeRevision = (row: Row) => sha256(JSON.stringify(row));
function allowed(principal: Principal): void {
  assertAgentActive(principal);
  if (!principal.agent && config.authMode === 'local') {
    const current = getActiveLocalAccount(principal.tenantId, principal.principalId);
    if (!current || AuthorizationService.resolveScope(current).aclFingerprint !== AuthorizationService.resolveScope(principal).aclFingerprint) {
      throw new KnowledgeChangeError('KNOWLEDGE_AUTHORIZATION_CHANGED', '계정이나 자료 접근 권한이 변경되었습니다. 현재 권한으로 다시 요청하세요.', 403);
    }
  }
  if (!principal.roles.some((role) => ['knowledge-curator','knowledge-admin','admin','platform-admin'].includes(role))
    || principal.agent && !principal.agent.scopes.includes('knowledge:propose')) {
    throw new KnowledgeChangeError('KNOWLEDGE_PROPOSAL_DENIED', '지식 변경 제안 권한이 필요합니다.', 403);
  }
}
function pageVisible(scope: EffectiveScope, row: Row): boolean {
  return row.tenant_id === scope.tenantId && row.status !== 'deleted'
    && AuthorizationService.canRead(scope, { tenantId: row.tenant_id, securityLabel: row.security_label })
    && (JSON.parse(row.evidence_ids_json) as string[]).every((evidence) => evidenceVisible(scope, evidence));
}
function targetPage(scope: EffectiveScope, proposal: Proposal): Row | null {
  if (!proposal.target_id) return null;
  const row = getDb().prepare('SELECT * FROM materialized_pages WHERE id = ? AND tenant_id = ? AND page_type = ?')
    .get(proposal.target_id, scope.tenantId, proposal.target_type) as Row | undefined;
  if (!row || !pageVisible(scope, row)) throw new KnowledgeChangeError('RESOURCE_NOT_FOUND', '변경할 지식을 찾을 수 없습니다.', 404);
  return row;
}
/** Clients receive the server's revision instead of reproducing an internal row hash. */
export function getKnowledgeChangeTarget(principal: Principal, scope: EffectiveScope, targetType: string, targetId: string): Row {
  allowed(principal);
  if (!['wiki', 'faq'].includes(targetType) || !targetId || targetId.length > 150) {
    throw new KnowledgeChangeError('INVALID_ARGUMENT', '변경 대상 종류와 ID를 확인하세요.');
  }
  const snapshot = targetPage(scope, {target_type: targetType as Proposal['target_type'], target_id: targetId, claims: [], request_key: 'read-target'})!;
  return {target_type: targetType, target_id: targetId, revision: knowledgeRevision(snapshot), snapshot};
}
function parseProposal(input: Row): Proposal {
  const keys = ['target_type','target_id','base_revision','title','claims','as_of','request_key'];
  if (!input || Array.isArray(input) || Object.keys(input).some((key) => !keys.includes(key)) || !['wiki','faq'].includes(input.target_type)
    || typeof input.request_key !== 'string' || !/^[\w.:-]{8,128}$/u.test(input.request_key)
    || input.title !== undefined && (typeof input.title !== 'string' || !input.title.trim() || input.title.length > 300)
    || input.target_id !== undefined && (typeof input.target_id !== 'string' || !input.target_id || typeof input.base_revision !== 'string' || !/^[a-f0-9]{64}$/u.test(input.base_revision))
    || input.as_of !== undefined && (typeof input.as_of !== 'string' || !Number.isFinite(Date.parse(input.as_of)) || Date.parse(input.as_of) > Date.now())) {
    throw new KnowledgeChangeError('INVALID_PROPOSAL', '변경 대상, 기준 버전, 주장과 요청 키를 확인하세요.');
  }
  if (JSON.stringify(input).length > 1_000_000) throw new KnowledgeChangeError('PROPOSAL_TOO_LARGE', '제안 내용을 1MB 이내로 나누어 제출하세요.', 413);
  return { target_type: input.target_type, ...(input.target_id ? { target_id: input.target_id, base_revision: input.base_revision } : {}),
    ...(input.title ? { title: input.title.trim() } : {}), claims: parseProposedClaims(input.claims),
    ...(input.as_of ? { as_of: new Date(input.as_of).toISOString() } : {}), request_key: input.request_key };
}
function serialize(row: Row): Row {
  return { id: row.id, target_type: row.target_type, target_id: row.target_id, requested_by: row.requested_by, connection_id: row.connection_id,
    status: row.status, task_id: row.task_id, proposal: JSON.parse(row.proposal_json), verification: JSON.parse(row.verification_json),
    before: row.before_json ? JSON.parse(row.before_json) : null, after: row.after_json ? JSON.parse(row.after_json) : null,
    applied_revision: row.applied_revision, created_at: row.created_at, updated_at: row.updated_at };
}
function readable(principal: Principal, scope: EffectiveScope, row: Row): boolean {
  const connection = row.connection_id ? getDb().prepare('SELECT owner_id FROM agent_connections WHERE tenant_id = ? AND id = ?').get(scope.tenantId, row.connection_id) as Row | undefined : undefined;
  const owns = row.requested_by === scope.principalId || connection?.owner_id === scope.principalId;
  if (!owns && (principal.agent || !principal.roles.some((role) => ['knowledge-curator','knowledge-admin','admin','platform-admin'].includes(role)))) return false;
  const proposal = JSON.parse(row.proposal_json) as Proposal;
  if (row.before_json && !pageVisible(scope, JSON.parse(row.before_json))) return false;
  return proposal.claims.every((claim) => claim.evidence.every((anchor) => {
    const source = getDb().prepare('SELECT id FROM evidence WHERE tenant_id = ? AND id = ?').get(scope.tenantId, anchor.evidence_id);
    return source ? evidenceVisible(scope, anchor.evidence_id) : row.status === 'held' && owns;
  }));
}
export function getKnowledgeChange(principal: Principal, scope: EffectiveScope, changeId: string): Row {
  const row = getDb().prepare('SELECT * FROM knowledge_changes WHERE tenant_id = ? AND id = ?').get(scope.tenantId, changeId) as Row | undefined;
  if (!row || !readable(principal, scope, row)) throw new KnowledgeChangeError('RESOURCE_NOT_FOUND', '지식 변경을 찾을 수 없습니다.', 404);
  return serialize(row);
}
export function listKnowledgeChanges(principal: Principal, scope: EffectiveScope, options: { limit?: number; cursor?: string; status?: string } = {}) {
  const limit = options.limit ?? 20;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || options.status && !['verifying','held','applied','rejected','rolled_back'].includes(options.status)) {
    throw new KnowledgeChangeError('INVALID_ARGUMENT', '조회 개수(1~100)와 변경 상태를 확인하세요.');
  }
  const fingerprint = sha256(JSON.stringify([scope.aclFingerprint, scope.principalId, options.status || '']));
  let position: { at: string; id: string } | null = null;
  if (options.cursor) {
    try {
      if (options.cursor.length > 2048 || !isTenantEncryptedField(options.cursor)) throw new Error();
      const parsed = JSON.parse(decryptTenantSecret(scope.tenantId, options.cursor)!);
      if (parsed.purpose !== 'knowledge-change-cursor' || parsed.fingerprint !== fingerprint || typeof parsed.at !== 'string' || typeof parsed.id !== 'string') throw new Error();
      position = parsed;
    } catch { throw new KnowledgeChangeError('CURSOR_INVALID', '조회 범위가 변경되었습니다. 첫 페이지부터 조회하세요.'); }
  }
  const changes: Row[] = [];
  let scanned = 0, exhausted = false;
  // Bound ACL evaluation while retaining a continuation for sparsely visible histories.
  while (changes.length < limit && scanned < 2000) {
    const params: (string | number)[] = [scope.tenantId];
    const conditions = ['tenant_id = ?'];
    if (options.status) { conditions.push('status = ?'); params.push(options.status); }
    if (position) { conditions.push('(created_at < ? OR (created_at = ? AND id < ?))'); params.push(position.at, position.at, position.id); }
    const rows = getDb().prepare(`SELECT * FROM knowledge_changes WHERE ${conditions.join(' AND ')} ORDER BY created_at DESC, id DESC LIMIT 200`).all(...params) as Row[];
    if (!rows.length) { exhausted = true; break; }
    for (const row of rows) {
      scanned++; position = { at: row.created_at, id: row.id };
      if (readable(principal, scope, row)) changes.push(serialize(row));
      if (changes.length === limit) break;
    }
    if (changes.length < limit && rows.length < 200) { exhausted = true; break; }
  }
  return { changes, cursor: !exhausted && position
    ? encryptTenantSecret(scope.tenantId, JSON.stringify({ purpose: 'knowledge-change-cursor', ...position, fingerprint })).ciphertext : null, limit };
}
function hold(changeId: string, scope: EffectiveScope, verification: FactVerification | Row, reasons: string[] = []): Row {
  getDb().prepare("UPDATE knowledge_changes SET status = 'held', verification_json = ?, updated_at = ? WHERE id = ? AND tenant_id = ?")
    .run(JSON.stringify({ ...verification, passed: false, hold_reasons: reasons }), nowIso(), changeId, scope.tenantId);
  appendAudit({ tenantId: scope.tenantId, principalId: scope.principalId, action: 'knowledge.change.hold', resourceType: 'knowledge_change',
    resourceId: changeId, correlationId: changeId, details: { rule_version: verification.rule_version, reasons, claims: verification.claims } });
  return serialize(getDb().prepare('SELECT * FROM knowledge_changes WHERE id = ?').get(changeId) as Row);
}
function pageSnapshot(scope: EffectiveScope, page: Row): void {
  getDb().prepare('INSERT INTO page_revisions (id,tenant_id,page_id,snapshot_json,created_by,created_at) VALUES (?,?,?,?,?,?)')
    .run(id('rev'), scope.tenantId, page.id, JSON.stringify(page), scope.principalId, nowIso());
}
async function verifyAndApply(principal: Principal, scope: EffectiveScope, changeId: string, proposal: Proposal): Promise<Row> {
  let verification: FactVerification;
  try { verification = await factVerifier.verify(scope, proposal.claims, proposal.as_of); }
  catch { return transaction(() => hold(changeId, scope, { rule_version: 'fact-gate@1.0.0', claims: [] }, ['VERIFIER_UNAVAILABLE'])); }
  return transaction((db) => {
    try { allowed(principal); assertTaskActive(); } catch (error) { return hold(changeId, scope, verification, [error instanceof TaskRuntimeError ? 'TASK_CANCELLED' : 'AUTHORIZATION_CHANGED']); }
    let before: Row | null;
    try { before = targetPage(scope, proposal); } catch { return hold(changeId, scope, verification, ['TARGET_UNAVAILABLE']); }
    if (before && (knowledgeRevision(before) !== proposal.base_revision || before.status === 'pending_approval')) return hold(changeId, scope, verification, ['TARGET_REVISION_CHANGED']);
    if (!verification.passed) return hold(changeId, scope, verification);
    // Verify again inside the write transaction. External/model checks never grant write authority on their own.
    const current = verifyProposedClaims(scope, proposal.claims, verification.as_of);
    if (!current.passed || JSON.stringify(current.sources) !== JSON.stringify(verification.sources)) return hold(changeId, scope, current, ['SOURCE_CHANGED_DURING_VERIFICATION']);
    const sourceTitles = current.sources.map((source) => (db.prepare('SELECT title FROM documents WHERE tenant_id = ? AND id = ?')
      .get(scope.tenantId, source.document_id) as Row).title as string);
    const title = proposal.title || before?.title || sourceTitles[0];
    if (title !== before?.title && !sourceTitles.includes(title) && !proposal.claims.some((claim) => claim.text === title)) return hold(changeId, scope, current, ['TITLE_NOT_GROUNDED']);
    const pageId = before?.id || id('page');
    const now = nowIso();
    const evidenceIds = [...new Set(proposal.claims.flatMap((claim) => claim.evidence.map((anchor) => anchor.evidence_id)))];
    const labels = ['public','internal','confidential','restricted'];
    const evidenceLabels = evidenceIds.flatMap((evidenceId) => {
      const row = db.prepare(`SELECT e.security_label AS evidence_label,f.security_label AS fragment_label,d.security_label AS document_label FROM evidence e
        JOIN fragments f ON f.id=e.fragment_id AND f.tenant_id=e.tenant_id JOIN documents d ON d.id=e.document_id AND d.tenant_id=e.tenant_id WHERE e.tenant_id=? AND e.id=?`)
        .get(scope.tenantId, evidenceId) as Row;
      return [row.evidence_label, row.fragment_label, row.document_label];
    });
    const security = labels[Math.max(...evidenceLabels.map((label) => labels.indexOf(label)), before ? labels.indexOf(before.security_label) : 0)];
    const sourceSnapshot = JSON.stringify({ change_id: changeId, rule_version: current.rule_version, sources: current.sources });
    const summary = `${proposal.as_of ? `${proposal.as_of.slice(0, 10)} 기준: ` : ''}${proposal.claims[0].text}`;
    if (before) pageSnapshot(scope, before);
    db.prepare(`INSERT INTO materialized_pages (id,tenant_id,page_type,slug,title,summary,body_json,evidence_ids_json,generator_version,source_snapshot,stale,status,security_label,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,0,'published',?,?,?) ON CONFLICT(id) DO UPDATE SET title=excluded.title,summary=excluded.summary,body_json=excluded.body_json,
      evidence_ids_json=excluded.evidence_ids_json,generator_version=excluded.generator_version,source_snapshot=excluded.source_snapshot,stale=0,status='published',security_label=excluded.security_label,updated_at=excluded.updated_at`)
      .run(pageId, scope.tenantId, proposal.target_type, before?.slug || `verified-${pageId}`, title, summary,
        JSON.stringify({ ...(proposal.as_of ? { as_of: proposal.as_of } : {}), sections: [...(proposal.as_of ? [`기준 시점: ${proposal.as_of.slice(0, 10)}`] : []), ...proposal.claims.map((claim) => claim.text)] }), JSON.stringify(evidenceIds), 'verified-change@1.0.0', sourceSnapshot, security, before?.created_at || now, now);
    const after = db.prepare('SELECT * FROM materialized_pages WHERE id = ?').get(pageId) as Row;
    pageSnapshot(scope, after);
    db.prepare("UPDATE knowledge_changes SET target_id=?,status='applied',verification_json=?,before_json=?,after_json=?,applied_revision=?,updated_at=? WHERE id=?")
      .run(pageId, JSON.stringify(current), before ? JSON.stringify(before) : null, JSON.stringify(after), knowledgeRevision(after), now, changeId);
    appendAudit({ tenantId: scope.tenantId, principalId: scope.principalId, action: 'knowledge.change.auto_apply', resourceType: 'knowledge_change', resourceId: changeId,
      correlationId: changeId, details: { target_id: pageId, rule_version: current.rule_version, evidence_ids: evidenceIds, connection_id: principal.agent?.connectionId || null } });
    syncKnowledgePacksForEvidence(scope.tenantId, evidenceIds);
    invalidateSearchCache();
    return serialize(db.prepare('SELECT * FROM knowledge_changes WHERE id=?').get(changeId) as Row);
  });
}
export async function submitKnowledgeChange(principal: Principal, scope: EffectiveScope, input: Row): Promise<Row> {
  allowed(principal);
  const proposal = parseProposal(input);
  const requestHash = sha256(JSON.stringify(proposal));
  let stored = getDb().prepare('SELECT * FROM knowledge_changes WHERE tenant_id=? AND requested_by=? AND request_key=?')
    .get(scope.tenantId, scope.principalId, proposal.request_key) as Row | undefined;
  if (stored) {
    if (stored.request_hash !== requestHash) throw new KnowledgeChangeError('IDEMPOTENCY_CONFLICT', '같은 요청 키로 다른 변경을 제출할 수 없습니다.', 409);
    if (stored.status !== 'verifying') return getKnowledgeChange(principal, scope, stored.id);
    if (inFlight.has(stored.id)) return inFlight.get(stored.id)!;
  } else {
    const before = targetPage(scope, proposal);
    if (before && knowledgeRevision(before) !== proposal.base_revision) throw new KnowledgeChangeError('TARGET_REVISION_CONFLICT', '지식이 변경되었습니다. 최신 내용을 기준으로 제안하세요.', 409);
    quotaService.checkAndIncrement({ tenantId: scope.tenantId, principalId: scope.principalId, tool: 'knowledge.propose_change' });
    const changeId = id('chg'); const now = nowIso();
    getDb().prepare(`INSERT INTO knowledge_changes (id,tenant_id,requested_by,connection_id,request_key,request_hash,target_type,target_id,base_revision,proposal_json,status,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,'verifying',?,?)`).run(changeId, scope.tenantId, scope.principalId, principal.agent?.connectionId || null,
      proposal.request_key, requestHash, proposal.target_type, proposal.target_id || null, proposal.base_revision || null, JSON.stringify(proposal), now, now);
    stored = getDb().prepare('SELECT * FROM knowledge_changes WHERE id=?').get(changeId) as Row;
  }
  if (currentTaskId()) getDb().prepare('UPDATE knowledge_changes SET task_id=COALESCE(task_id,?) WHERE id=?').run(currentTaskId()!, stored.id);
  const promise = verifyAndApply(principal, scope, stored.id, proposal).finally(() => inFlight.delete(stored!.id));
  inFlight.set(stored.id, promise);
  return promise;
}
export function rollbackKnowledgeChange(principal: Principal, scope: EffectiveScope, changeId: string): Row {
  allowed(principal);
  if (principal.agent) throw new KnowledgeChangeError('HUMAN_REVIEW_REQUIRED', '변경 복구는 지식 관리 화면에서 요청하세요.', 403);
  return transaction((db) => {
    const change = getKnowledgeChange(principal, scope, changeId);
    if (change.status === 'rolled_back') return change;
    if (change.status !== 'applied') throw new KnowledgeChangeError('CHANGE_NOT_APPLIED', '반영된 변경만 복구할 수 있습니다.', 409);
    const current = db.prepare('SELECT * FROM materialized_pages WHERE tenant_id=? AND id=?').get(scope.tenantId, change.target_id) as Row | undefined;
    if (!current || knowledgeRevision(current) !== change.applied_revision) throw new KnowledgeChangeError('ROLLBACK_CONFLICT', '반영 후 다른 편집이 있습니다. 현재 내용을 먼저 검토하세요.', 409);
    pageSnapshot(scope, current);
    if (change.before) {
      const old = change.before;
      const usable = materializedPageEvidenceAvailable(scope.tenantId, old);
      db.prepare(`UPDATE materialized_pages SET title=?,summary=?,body_json=?,evidence_ids_json=?,generator_version=?,source_snapshot=?,stale=?,status=?,security_label=?,category_id=?,updated_at=? WHERE id=?`)
        .run(old.title, old.summary, old.body_json, old.evidence_ids_json, old.generator_version, old.source_snapshot, usable ? old.stale : 1,
          usable ? old.status : 'draft', old.security_label, old.category_id || null, nowIso(), current.id);
    } else db.prepare("UPDATE materialized_pages SET status='deleted',stale=1,updated_at=? WHERE id=?").run(nowIso(), current.id);
    pageSnapshot(scope, db.prepare('SELECT * FROM materialized_pages WHERE id=?').get(current.id) as Row);
    db.prepare("UPDATE knowledge_changes SET status='rolled_back',updated_at=? WHERE id=?").run(nowIso(), changeId);
    appendAudit({ tenantId: scope.tenantId, principalId: scope.principalId, action: 'knowledge.change.rollback', resourceType: 'knowledge_change', resourceId: changeId, correlationId: changeId });
    syncKnowledgePacksForEvidence(scope.tenantId, JSON.parse(current.evidence_ids_json)); invalidateSearchCache();
    return serialize(db.prepare('SELECT * FROM knowledge_changes WHERE id=?').get(changeId) as Row);
  });
}

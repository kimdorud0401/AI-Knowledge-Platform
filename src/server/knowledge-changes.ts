import type { EffectiveScope, Principal, SecurityLabel } from '../shared/types.js';
import path from 'node:path';
import { assertAgentActive } from './agent-auth.js';
import { appendAudit } from './audit.js';
import { AuthorizationService } from './authz.js';
import { getDb, transaction } from './db.js';
import { factVerifier, parseProposedClaims, recheckFactVerification, type FactVerification, type ProposedClaim } from './fact-verifier.js';
import { id, nowIso, sha256 } from './id.js';
import { evidenceReadableForReview, evidenceVisible, materializedPageEvidenceAvailable } from './knowledge-visibility.js';
import { quotaService } from './quota.js';
import { invalidateSearchCache } from './search.js';
import { syncKnowledgePacksForEvidence } from './automatic-knowledge.js';
import { assertTaskActive, currentTaskId, TaskRuntimeError } from './task-control.js';
import { decryptTenantSecret, encryptTenantSecret } from './enterprise.js';
import { isTenantEncryptedField } from './crypto.js';
import { config } from './config.js';
import { getActiveLocalAccount } from './local-auth.js';
import { deleteDocumentCascade, ingestDocument, IngestError } from './ingest.js';
import { copyVerifiedSource, recordVerifiedSource, verifiedSourceState, verifiedSourceVersionReadable } from './source-lineage.js';
import { getGroundingRule, parseStructuredProposal, structuredType, structuredSnapshotReadable, structuredState, structuredAttestation,
  readableBindingReasons, structuredEvidenceIds, verifyStructuredProposal, type StructuredProposal, type StructuredVerification } from './structured-knowledge.js';
import { bundledWikiChangeReadable, parseBundledWikiReference, prepareBundledWikiChange, recordBundledWikiChange, recordBundledWikiReview, rollbackBundledWikiChange, type BundledWikiReference } from './bundled-wiki-merge.js';
import { BundledPackReviewError } from './bundled-pack-review.js';
import {factConflictComparisons} from './fact-conflicts.js';
import {parseEntityRegistration,prepareEntityRegistration,applyEntityRegistration,identitySnapshot,identitySnapshotReadable,registeredEntityCurrent,EntityIdentityError,type EntityRegistration} from './entity-identities.js';
import {reconcileDocumentOntologyRelations} from './ontology-relations.js';

type Row = Record<string, any>;
type Proposal = { target_type: 'wiki' | 'faq' | 'source' | 'statement' | 'relation' | 'entity'; entity?:EntityRegistration;target_id?: string; base_revision?: string; title?: string; collection_id?: string; project_id?: string; claims: ProposedClaim[]; as_of?: string; request_key: string; bundled_update?: BundledWikiReference }
  & Partial<Pick<StructuredProposal, 'statement' | 'relation' | 'grounding_rule_id' | 'grounding_rule_revision'>>;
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
function pageVisible(scope: EffectiveScope, row: Row, review=false): boolean {
  return row.tenant_id === scope.tenantId && row.status !== 'deleted'
    && AuthorizationService.canRead(scope, { tenantId: row.tenant_id, securityLabel: row.security_label })
    && (JSON.parse(row.evidence_ids_json) as string[]).every((evidence) => review ? evidenceReadableForReview(scope, evidence) : evidenceVisible(scope, evidence));
}
function targetPage(scope: EffectiveScope, proposal: Proposal): Row | null {
  if (!proposal.target_id) return null;
  if(proposal.target_type==='entity') {
    const snapshot=identitySnapshot(scope.tenantId,proposal.target_id);
    if(!snapshot||!identitySnapshotReadable(scope,snapshot))throw new KnowledgeChangeError('RESOURCE_NOT_FOUND','등록된 개체를 찾을 수 없습니다.',404);
    return snapshot;
  }
  if (proposal.target_type === 'source') return sourceSnapshot(scope, proposal.target_id);
  if (structuredType(proposal.target_type)) {
    const row = getDb().prepare(`SELECT * FROM ${proposal.target_type === 'statement' ? 'statements' : 'relations'} WHERE tenant_id=? AND id=?`)
      .get(scope.tenantId, proposal.target_id) as Row | undefined;
    if (!row || row.status === 'deleted' || !structuredSnapshotReadable(scope, row, proposal.target_type, true)) throw new KnowledgeChangeError('RESOURCE_NOT_FOUND', '변경할 지식을 찾을 수 없습니다.', 404);
    return row;
  }
  const row = getDb().prepare('SELECT * FROM materialized_pages WHERE id = ? AND tenant_id = ? AND page_type = ?')
    .get(proposal.target_id, scope.tenantId, proposal.target_type) as Row | undefined;
  if (!row || !pageVisible(scope, row, Boolean(proposal.bundled_update))) throw new KnowledgeChangeError('RESOURCE_NOT_FOUND', '변경할 지식을 찾을 수 없습니다.', 404);
  return row;
}
/** Clients receive the server's revision instead of reproducing an internal row hash. */
export function getKnowledgeChangeTarget(principal: Principal, scope: EffectiveScope, targetType: string, targetId: string): Row {
  allowed(principal);
  if (!['wiki', 'faq', 'source', 'statement', 'relation','entity'].includes(targetType) || !targetId || targetId.length > 150) {
    throw new KnowledgeChangeError('INVALID_ARGUMENT', '변경 대상 종류와 ID를 확인하세요.');
  }
  const snapshot = targetPage(scope, {target_type: targetType as Proposal['target_type'], target_id: targetId, claims: [], request_key: 'read-target'})!;
  return {target_type: targetType, target_id: targetId, revision: knowledgeRevision(snapshot), snapshot};
}
function parseProposal(input: Row): Proposal {
  const keys = ['target_type','target_id','base_revision','title','claims','as_of','request_key','collection_id','project_id','statement','relation','grounding_rule_id','grounding_rule_revision','bundled_update','entity'];
  if (!input || Array.isArray(input) || Object.keys(input).some((key) => !keys.includes(key)) || !['wiki','faq','source','statement','relation','entity'].includes(input.target_type)
    || typeof input.request_key !== 'string' || !/^[\w.:-]{8,128}$/u.test(input.request_key)
    || input.title !== undefined && (typeof input.title !== 'string' || !input.title.trim() || input.title.length > 300)
    || input.target_id !== undefined && (typeof input.target_id !== 'string' || !input.target_id || typeof input.base_revision !== 'string' || !/^[a-f0-9]{64}$/u.test(input.base_revision))
    || input.as_of !== undefined && (typeof input.as_of !== 'string' || !Number.isFinite(Date.parse(input.as_of)) || Date.parse(input.as_of) > Date.now())) {
    throw new KnowledgeChangeError('INVALID_PROPOSAL', '변경 대상, 기준 버전, 주장과 요청 키를 확인하세요.');
  }
  if ((input.target_type !== 'source' || input.target_id) && (input.collection_id !== undefined || input.project_id !== undefined)
    || input.target_type === 'source' && !input.target_id && (typeof input.collection_id !== 'string' || !/^[\w-]{1,100}$/u.test(input.collection_id))
    || input.project_id !== undefined && (typeof input.project_id !== 'string' || !/^[\w-]{1,100}$/u.test(input.project_id))) {
    throw new KnowledgeChangeError('INVALID_PROPOSAL', '새 원문에는 저장할 컬렉션을 지정하세요. 기존 원문의 저장 위치는 변경할 수 없습니다.');
  }
  if (JSON.stringify(input).length > 1_000_000) throw new KnowledgeChangeError('PROPOSAL_TOO_LARGE', '제안 내용을 1MB 이내로 나누어 제출하세요.', 413);
  const bundled = input.bundled_update === undefined ? undefined : parseBundledWikiReference(input.bundled_update);
  if (bundled && (input.target_type !== 'wiki' || !input.target_id || input.title !== undefined)) {
    throw new KnowledgeChangeError('INVALID_PROPOSAL', '배포 Wiki 병합에는 기존 Wiki를 지정하세요. 제목은 병합 선택으로 결정합니다.');
  }
  let entity:EntityRegistration|undefined;
  if(input.target_type==='entity') {
    if(!Array.isArray(input.claims)||input.claims.length||input.title!==undefined||input.as_of!==undefined||bundled)throw new KnowledgeChangeError('INVALID_ENTITY_REGISTRATION','개체 등록에는 구조화 원문과 빈 claims 목록을 지정하세요.');
    try{entity=parseEntityRegistration(input.entity);}catch(error){throw new KnowledgeChangeError((error as EntityIdentityError).code||'INVALID_ENTITY_REGISTRATION','원천 ID·개체 메타데이터·원문 버전을 확인하세요.');}
  } else if(input.entity!==undefined)throw new KnowledgeChangeError('INVALID_PROPOSAL','개체 메타데이터는 entity 변경에만 사용합니다.');
  const claims = entity || bundled && Array.isArray(input.claims) && !input.claims.length ? [] : parseProposedClaims(input.claims);
  if (!structuredType(input.target_type) && ['statement','relation','grounding_rule_id','grounding_rule_revision'].some(key => input[key] !== undefined)) {
    throw new KnowledgeChangeError('INVALID_PROPOSAL', '구조화된 값은 사실·관계 변경에만 사용할 수 있습니다.');
  }
  return { target_type: input.target_type, ...(input.target_id ? { target_id: input.target_id, base_revision: input.base_revision } : {}),
    ...(input.title ? { title: input.title.trim() } : {}), ...(input.collection_id ? {collection_id: input.collection_id} : {}), ...(input.project_id ? {project_id: input.project_id} : {}), claims,
    ...(structuredType(input.target_type) ? parseStructuredProposal({...input, claims}) : {}),
    ...(entity?{entity}:{}),
    ...(bundled ? {bundled_update: bundled} : {}),
    ...(input.as_of ? { as_of: new Date(input.as_of).toISOString() } : {}), request_key: input.request_key };
}
function serialize(row: Row, scope: EffectiveScope): Row {
  const after = row.after_json ? JSON.parse(row.after_json) : null;
  const sourceState = row.target_type === 'source' && after ? verifiedSourceState(row.tenant_id, after.version_id) : null;
  const sourceIsCurrent = sourceState && Boolean(getDb().prepare('SELECT 1 FROM documents WHERE tenant_id=? AND id=? AND current_version=? AND status<>\'deleted\'')
    .get(row.tenant_id, after.id, after.current_version));
  let structuredReview: Row | undefined;
  if (structuredType(row.target_type) && after) {
    const current = getDb().prepare(`SELECT * FROM ${row.target_type === 'statement' ? 'statements' : 'relations'} WHERE tenant_id=? AND id=?`)
      .get(row.tenant_id, row.target_id) as Row | undefined;
    structuredReview = {...structuredState(after, row.target_type), is_current: Boolean(current && current.verification_json === after.verification_json
      && current.status !== 'deleted' && current.knowledge_status !== 'rejected' && structuredState(current, row.target_type)?.reason !== 'STRUCTURED_PAYLOAD_CHANGED')};
  }
  const verification = JSON.parse(row.verification_json);
  if (structuredType(row.target_type) && verification.grounding?.reasons) {
    const ids = verification.grounding.bindings.map((binding: Row) => binding.id);
    verification.grounding.reasons = readableBindingReasons(scope,ids,verification.grounding.reasons);
    if (verification.hold_reasons) verification.hold_reasons = readableBindingReasons(scope,ids,verification.hold_reasons);
  }
  if (verification.claims) verification.claims = verification.claims.map((check: Row) => {
    const {conflicts, conflicts_truncated, ...safe} = check;
    if (!Array.isArray(conflicts) || !conflicts.length) return safe;
    const comparisons = factConflictComparisons(scope, conflicts);
    return {...safe, conflict_comparisons: comparisons,
      ...(conflicts_truncated && !comparisons.some(item => item.state === 'unavailable') ? {conflicts_truncated: true} : {})};
  });
  return { id: row.id, target_type: row.target_type, target_id: row.target_id, requested_by: row.requested_by, connection_id: row.connection_id,
    status: row.status, task_id: row.task_id, proposal: JSON.parse(row.proposal_json), verification,
    before: row.before_json ? JSON.parse(row.before_json) : null, after,
    ...(sourceState ? {source_review: {...sourceState, is_current: sourceIsCurrent}} : {}),
    ...(structuredReview ? {structured_review: structuredReview} : {}),
    ...(row.target_type==='entity'&&after?{identity_review:{current:registeredEntityCurrent(after)}}:{}),
    applied_revision: row.applied_revision, created_at: row.created_at, updated_at: row.updated_at };
}
function readable(principal: Principal, scope: EffectiveScope, row: Row): boolean {
  const connection = row.connection_id ? getDb().prepare('SELECT owner_id FROM agent_connections WHERE tenant_id = ? AND id = ?').get(scope.tenantId, row.connection_id) as Row | undefined : undefined;
  const owns = row.requested_by === scope.principalId || connection?.owner_id === scope.principalId;
  if (!owns && (principal.agent || !principal.roles.some((role) => ['knowledge-curator','knowledge-admin','admin','platform-admin'].includes(role)))) return false;
  const proposal = JSON.parse(row.proposal_json) as Proposal;
  if(row.target_type==='entity') {
    for(const snapshot of [row.before_json,row.after_json])if(snapshot&&!identitySnapshotReadable(scope,JSON.parse(snapshot)))return false;
    return !!proposal.entity&&evidenceReadableForReview(scope,proposal.entity.evidence_id);
  }
  if (row.target_type === 'source') {
    if (row.target_id && !sourceSnapshotReadable(scope, row.target_id)) return false;
    for (const snapshot of [row.before_json, row.after_json]) if (snapshot) {
      const historical = JSON.parse(snapshot);
      if (!sourceSnapshotReadable(scope, historical.id, historical.security_label)
        || !verifiedSourceVersionReadable(scope, historical.version_id, 0, true)) return false;
    }
  } else if (structuredType(row.target_type)) {
    for (const snapshot of [row.before_json, row.after_json]) if (snapshot && !structuredSnapshotReadable(scope, JSON.parse(snapshot), row.target_type, true)) return false;
    const value = proposal[row.target_type];
    if (value && !structuredSnapshotReadable(scope, {tenant_id: scope.tenantId, security_label: 'public', ...value}, row.target_type, true)) return false;
  } else if (proposal.bundled_update) {
    if (!bundledWikiChangeReadable(principal, scope, proposal.bundled_update, row.id)) return false;
    for (const snapshot of [row.before_json, row.after_json]) if (snapshot && !pageVisible(scope, JSON.parse(snapshot), true)) return false;
  } else if (row.before_json && !pageVisible(scope, JSON.parse(row.before_json))) return false;
  return proposal.claims.every((claim) => claim.evidence.every((anchor) => {
    const source = getDb().prepare('SELECT id FROM evidence WHERE tenant_id = ? AND id = ?').get(scope.tenantId, anchor.evidence_id);
    return (row.target_type === 'source' || structuredType(row.target_type) || Boolean(proposal.bundled_update)) && evidenceReadableForReview(scope, anchor.evidence_id)
      || (source ? evidenceVisible(scope, anchor.evidence_id) : row.status === 'held' && owns);
  }));
}
export function getKnowledgeChange(principal: Principal, scope: EffectiveScope, changeId: string): Row {
  const row = getDb().prepare('SELECT * FROM knowledge_changes WHERE tenant_id = ? AND id = ?').get(scope.tenantId, changeId) as Row | undefined;
  if (!row || !readable(principal, scope, row)) throw new KnowledgeChangeError('RESOURCE_NOT_FOUND', '지식 변경을 찾을 수 없습니다.', 404);
  return serialize(row, scope);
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
      if (readable(principal, scope, row)) changes.push(serialize(row, scope));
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
    resourceId: changeId, correlationId: changeId, details: { rule_version: verification.rule_version, reasons,
      claims: verification.claims?.map(({conflicts: _conflicts, conflicts_truncated: _truncated, ...check}: Row) => check) } });
  return serialize(getDb().prepare('SELECT * FROM knowledge_changes WHERE id = ?').get(changeId) as Row, scope);
}
function verifyAndApplyEntity(principal:Principal,scope:EffectiveScope,changeId:string,proposal:Proposal):Row {
  try{return transaction(db=>{
    allowed(principal);assertTaskActive();
    const prepared=prepareEntityRegistration(scope,proposal.entity!);
    if(proposal.target_id&&proposal.target_id!==prepared.entityId)throw new EntityIdentityError('ENTITY_TARGET_IDENTITY_CHANGED');
    const before=identitySnapshot(scope.tenantId,prepared.entityId);
    if(proposal.target_id&&(!before||knowledgeRevision(before)!==proposal.base_revision))throw new EntityIdentityError('TARGET_REVISION_CHANGED');
    const after=applyEntityRegistration(scope,proposal.entity!,prepared,!!proposal.target_id);
    for(const documentId of new Set<string>([...(before?.mention_bindings||[]),...after.mention_bindings].map((b:Row)=>b.document_id)))
      reconcileDocumentOntologyRelations({tenantId:scope.tenantId,documentId,db});
    const final=identitySnapshot(scope.tenantId,prepared.entityId)!;
    const verification={passed:true,rule_version:'entity-identity@1.0.0',claims:[],source_version_id:prepared.source.version_id,source_hash:prepared.source.content_hash};
    db.prepare("UPDATE knowledge_changes SET target_id=?,status='applied',verification_json=?,before_json=?,after_json=?,applied_revision=?,updated_at=? WHERE tenant_id=? AND id=?")
      .run(prepared.entityId,JSON.stringify(verification),before?JSON.stringify(before):null,JSON.stringify(final),knowledgeRevision(final),nowIso(),scope.tenantId,changeId);
    appendAudit({tenantId:scope.tenantId,principalId:scope.principalId,action:'knowledge.change.auto_apply',resourceType:'knowledge_change',resourceId:changeId,correlationId:changeId,
      details:{target_type:'entity',target_id:prepared.entityId,rule_version:verification.rule_version,evidence_id:proposal.entity!.evidence_id}});
    invalidateSearchCache();return serialize(db.prepare('SELECT * FROM knowledge_changes WHERE tenant_id=? AND id=?').get(scope.tenantId,changeId) as Row,scope);
  });}catch(error){return transaction(()=>hold(changeId,scope,{rule_version:'entity-identity@1.0.0',claims:[]},[(error as {code?:string}).code||'ENTITY_REGISTRATION_UNAVAILABLE']));}
}
function rollbackEntityChange(principal:Principal,scope:EffectiveScope,changeId:string):Row {
  return transaction(db=>{
    allowed(principal);const change=getKnowledgeChange(principal,scope,changeId);
    if(change.status==='rolled_back')return change;
    if(change.status!=='applied')throw new KnowledgeChangeError('CHANGE_NOT_APPLIED','반영된 변경만 복구할 수 있습니다.',409);
    const current=identitySnapshot(scope.tenantId,change.target_id);
    if(!current||knowledgeRevision(current)!==change.applied_revision)throw new KnowledgeChangeError('ROLLBACK_CONFLICT','반영 후 다른 편집이 있습니다.',409);
    const before=change.before as Row|null;
    db.prepare('DELETE FROM entity_mention_bindings WHERE tenant_id=? AND entity_id=?').run(scope.tenantId,current.id);
    db.prepare('DELETE FROM entity_identities WHERE tenant_id=? AND entity_id=?').run(scope.tenantId,current.id);
    if(before) {
      const columns=(db.prepare('PRAGMA table_info(entities)').all() as Array<{name:string}>).map(v=>v.name).filter(name=>!['id','tenant_id'].includes(name)&&Object.hasOwn(before,name));
      db.prepare(`UPDATE entities SET ${columns.map(name=>name+'=?').join(',')} WHERE tenant_id=? AND id=?`).run(...columns.map(name=>before[name]),scope.tenantId,current.id);
      if(before.identity_registration){const row=before.identity_registration,keys=Object.keys(row);db.prepare(`INSERT INTO entity_identities(${keys.join(',')}) VALUES(${keys.map(()=>'?').join(',')})`).run(...keys.map(k=>row[k]));}
      for(const row of before.mention_bindings){const keys=Object.keys(row);db.prepare(`INSERT INTO entity_mention_bindings(${keys.join(',')}) VALUES(${keys.map(()=>'?').join(',')})`).run(...keys.map(k=>row[k]));}
    } else db.prepare("UPDATE entities SET status='deleted',updated_at=? WHERE tenant_id=? AND id=?").run(nowIso(),scope.tenantId,current.id);
    for(const documentId of new Set<string>([...current.mention_bindings,...(before?.mention_bindings||[])].map((b:Row)=>b.document_id)))
      reconcileDocumentOntologyRelations({tenantId:scope.tenantId,documentId,db});
    db.prepare("UPDATE knowledge_changes SET status='rolled_back',updated_at=? WHERE tenant_id=? AND id=?").run(nowIso(),scope.tenantId,changeId);
    appendAudit({tenantId:scope.tenantId,principalId:scope.principalId,action:'knowledge.change.rollback',resourceType:'knowledge_change',resourceId:changeId,correlationId:changeId,details:{target_type:'entity',target_id:current.id}});
    invalidateSearchCache();return serialize(db.prepare('SELECT * FROM knowledge_changes WHERE tenant_id=? AND id=?').get(scope.tenantId,changeId) as Row,scope);
  });
}
function verifyAndApplyStructured(principal: Principal, scope: EffectiveScope, changeId: string, proposal: Proposal & StructuredProposal,
  verification: FactVerification, initial: StructuredVerification): Row {
  return transaction(db => {
    try {allowed(principal); assertTaskActive();} catch (error) {return hold(changeId, scope, verification, [error instanceof TaskRuntimeError ? 'TASK_CANCELLED' : 'AUTHORIZATION_CHANGED']);}
    let before: Row | null;
    try {before = targetPage(scope, proposal);} catch {return hold(changeId, scope, verification, ['TARGET_UNAVAILABLE']);}
    if (before && knowledgeRevision(before) !== proposal.base_revision) return hold(changeId, scope, verification, ['TARGET_REVISION_CHANGED']);
    const value = proposal[proposal.target_type]! as Row;
    const identity = proposal.target_type === 'statement' ? ['subject_id','predicate'] : ['source_id','type'];
    if (before && identity.some(key => before![key] !== value[key])) return hold(changeId, scope, verification, ['STRUCTURED_TARGET_IDENTITY_CHANGED']);
    if (!verification.passed || !initial.passed) return hold(changeId, scope, {...verification, grounding: initial}, initial.reasons);
    const current = recheckFactVerification(scope, proposal.claims, verification, proposal.as_of,
      proposal.target_type === 'relation' ? {relationTemplate: getGroundingRule(scope.tenantId, proposal.grounding_rule_id)?.template} : {});
    if (!current.passed || JSON.stringify(current.sources) !== JSON.stringify(verification.sources)) return hold(changeId, scope, current, ['SOURCE_CHANGED_DURING_VERIFICATION']);
    const grounding = verifyStructuredProposal(scope, proposal);
    if (!grounding.passed || JSON.stringify(grounding) !== JSON.stringify(initial)) return hold(changeId, scope, {...current, grounding}, [...grounding.reasons, 'STRUCTURED_CONTEXT_CHANGED']);
    const table = proposal.target_type === 'statement' ? 'statements' : 'relations', targetId = before?.id || id(proposal.target_type === 'statement' ? 'stmt' : 'rel'), at = nowIso();
    const evidenceIds = [...new Set(proposal.claims[0].evidence.map(anchor => anchor.evidence_id))];
    const labels = ['public','internal','confidential','restricted'];
    const proofLabels = evidenceIds.flatMap(evidenceId => {
      const row = db.prepare(`SELECT e.security_label,f.security_label AS fragment_label,d.security_label AS document_label FROM evidence e
        JOIN fragments f ON f.tenant_id=e.tenant_id AND f.id=e.fragment_id JOIN documents d ON d.tenant_id=e.tenant_id AND d.id=e.document_id WHERE e.tenant_id=? AND e.id=?`)
        .get(scope.tenantId, evidenceId) as Row;
      return [row.security_label,row.fragment_label,row.document_label];
    });
    const entityLabels = grounding.bindings.map(binding => (db.prepare('SELECT security_label FROM entities WHERE tenant_id=? AND id=?').get(scope.tenantId, binding.id) as Row).security_label);
    const security = labels[Math.max(...[...proofLabels, ...entityLabels, before?.security_label || 'public'].map(label => labels.indexOf(label)))];
    if (proposal.target_type === 'statement') {
      db.prepare(`INSERT INTO statements(id,tenant_id,subject_id,predicate,object_text,knowledge_type,knowledge_status,confidence,evidence_ids_json,security_label,valid_from,valid_to,observed_at,created_at)
        VALUES(?,?,?,?,?,'Fact','published',1,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET object_text=excluded.object_text,knowledge_type='Fact',knowledge_status='published',confidence=1,
        evidence_ids_json=excluded.evidence_ids_json,security_label=excluded.security_label,valid_from=excluded.valid_from,valid_to=excluded.valid_to,observed_at=excluded.observed_at,
        superseded=0,superseded_at=NULL,superseded_by=NULL,deprecation_reason=NULL,conflict_id=NULL,source_run_id=NULL,artifact_ids_json='[]'`)
        .run(targetId, scope.tenantId, value.subject_id, value.predicate, value.object_text, JSON.stringify(evidenceIds), security, proposal.as_of || null, proposal.as_of || null, at, before?.created_at || at);
    } else {
      db.prepare(`INSERT INTO relations(id,tenant_id,source_id,target_id,type,label,confidence,status,extractor_version,evidence_id,security_label,valid_from,valid_to,observed_at,created_at)
        VALUES(?,?,?,?,?,?,1,'published','structured-fact@1.0.0',?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET target_id=excluded.target_id,label=excluded.label,confidence=1,status='published',
        extractor_version=excluded.extractor_version,evidence_id=excluded.evidence_id,security_label=excluded.security_label,valid_from=excluded.valid_from,valid_to=excluded.valid_to,
        observed_at=excluded.observed_at,superseded=0,superseded_at=NULL,superseded_by=NULL`)
        .run(targetId, scope.tenantId, value.source_id, value.target_id, value.type, grounding.rendered!, evidenceIds[0], security, proposal.as_of || null, proposal.as_of || null, at, before?.created_at || at);
    }
    const stored = db.prepare(`SELECT * FROM ${table} WHERE tenant_id=? AND id=?`).get(scope.tenantId, targetId) as Row;
    db.prepare(`UPDATE ${table} SET verification_json=? WHERE tenant_id=? AND id=?`)
      .run(structuredAttestation(stored, proposal.target_type, grounding, current, changeId, proposal.as_of), scope.tenantId, targetId);
    const after = db.prepare(`SELECT * FROM ${table} WHERE tenant_id=? AND id=?`).get(scope.tenantId, targetId) as Row;
    db.prepare("UPDATE knowledge_changes SET target_id=?,status='applied',verification_json=?,before_json=?,after_json=?,applied_revision=?,updated_at=? WHERE id=?")
      .run(targetId, JSON.stringify({...current, grounding}), before ? JSON.stringify(before) : null, JSON.stringify(after), knowledgeRevision(after), at, changeId);
    appendAudit({tenantId: scope.tenantId, principalId: scope.principalId, action: 'knowledge.change.auto_apply', resourceType: 'knowledge_change', resourceId: changeId,
      correlationId: changeId, details: {target_type: proposal.target_type, target_id: targetId, rule_version: 'structured-fact@1.0.0', grounding_rule: grounding.rule!.id,
        grounding_revision: grounding.rule!.revision, evidence_ids: evidenceIds, connection_id: principal.agent?.connectionId || null}});
    invalidateSearchCache();
    return serialize(db.prepare('SELECT * FROM knowledge_changes WHERE id=?').get(changeId) as Row, scope);
  });
}
function rollbackStructuredChange(principal: Principal, scope: EffectiveScope, changeId: string): Row {
  return transaction(db => {
    allowed(principal);
    const change = getKnowledgeChange(principal, scope, changeId);
    if (change.status === 'rolled_back') return change;
    if (change.status !== 'applied') throw new KnowledgeChangeError('CHANGE_NOT_APPLIED', '반영된 변경만 복구할 수 있습니다.', 409);
    const type = change.target_type as StructuredProposal['target_type'], table = type === 'statement' ? 'statements' : 'relations';
    const current = db.prepare(`SELECT * FROM ${table} WHERE tenant_id=? AND id=?`).get(scope.tenantId, change.target_id) as Row | undefined;
    if (!current || knowledgeRevision(current) !== change.applied_revision) throw new KnowledgeChangeError('ROLLBACK_CONFLICT', '반영 후 다른 편집이 있습니다. 현재 내용을 먼저 검토하세요.', 409);
    if (change.before) {
      const previous: Row = {...change.before};
      const usable = !structuredState(previous, type)?.stale && structuredSnapshotReadable(scope, previous, type);
      if (!usable) {
        if (type === 'statement') {previous.knowledge_status = 'deprecated'; previous.deprecation_reason = 'source_changed';}
        else previous.status = 'deprecated';
        previous.superseded = 1; previous.superseded_at = nowIso();
      }
      const columns = (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{name:string}>).map(column => column.name).filter(name => !['id','tenant_id'].includes(name) && Object.hasOwn(previous, name));
      db.prepare(`UPDATE ${table} SET ${columns.map(name => `${name}=?`).join(',')} WHERE tenant_id=? AND id=?`)
        .run(...columns.map(name => previous[name]), scope.tenantId, current.id);
    } else if (type === 'statement') db.prepare("UPDATE statements SET knowledge_status='rejected',superseded=1,superseded_at=?,deprecation_reason='verified_change_rolled_back' WHERE tenant_id=? AND id=?").run(nowIso(), scope.tenantId, current.id);
    else db.prepare("UPDATE relations SET status='deleted',superseded=1,superseded_at=? WHERE tenant_id=? AND id=?").run(nowIso(), scope.tenantId, current.id);
    db.prepare("UPDATE knowledge_changes SET status='rolled_back',updated_at=? WHERE id=?").run(nowIso(), changeId);
    appendAudit({tenantId: scope.tenantId, principalId: scope.principalId, action: 'knowledge.change.rollback', resourceType: 'knowledge_change', resourceId: changeId, correlationId: changeId,
      details: {target_type: type, target_id: current.id, evidence_ids: structuredEvidenceIds(current)}});
    invalidateSearchCache();
    return serialize(db.prepare('SELECT * FROM knowledge_changes WHERE id=?').get(changeId) as Row, scope);
  });
}
function pageSnapshot(scope: EffectiveScope, page: Row): void {
  getDb().prepare('INSERT INTO page_revisions (id,tenant_id,page_id,snapshot_json,created_by,created_at) VALUES (?,?,?,?,?,?)')
    .run(id('rev'), scope.tenantId, page.id, JSON.stringify(page), scope.principalId, nowIso());
}
async function verifyAndApply(principal: Principal, scope: EffectiveScope, changeId: string, proposal: Proposal): Promise<Row> {
  if(proposal.target_type==='entity')return verifyAndApplyEntity(principal,scope,changeId,proposal);
  const grounding = structuredType(proposal.target_type) ? verifyStructuredProposal(scope, proposal as StructuredProposal) : null;
  // Validate the complete merged text before invoking a verifier, then reconstruct
  // it under the write transaction so neither edits nor a new release can race it.
  const prepareWiki = () => {
    if (!proposal.bundled_update) return null;
    const prepared = prepareBundledWikiChange(principal, scope, proposal.bundled_update, proposal.claims);
    if (prepared.plan.target_id !== proposal.target_id) throw new BundledPackReviewError('BUNDLED_WIKI_TARGET_MISMATCH', '배포 항목의 Wiki와 변경 대상이 다릅니다.', 409);
    const required = prepared.plan.required_as_of;
    if (required ? !proposal.as_of || !Number.isFinite(Date.parse(required)) || Date.parse(required) !== Date.parse(proposal.as_of) : proposal.as_of !== undefined) {
      throw new BundledPackReviewError('BUNDLED_WIKI_TIME_MISMATCH', 'Wiki에 기록된 기준 시점으로 검증해야 합니다.', 409);
    }
    if (proposal.as_of) prepared.body.as_of = proposal.as_of;
    return prepared;
  };
  try {
    const prepared = prepareWiki();
    if (prepared) recordBundledWikiReview(scope,changeId,prepared);
    if (prepared && !prepared.coverage.passed) return transaction(() => hold(changeId, scope, {rule_version:'fact-gate@1.0.0',claims:[],coverage:prepared.coverage}, ['BUNDLED_WIKI_UNGROUNDED_TEXT']));
  } catch (error) {
    if (!(error instanceof BundledPackReviewError)) throw error;
    return transaction(() => hold(changeId, scope, {rule_version:'fact-gate@1.0.0',claims:[]}, [error.code]));
  }
  let verification: FactVerification;
  try { verification = await factVerifier.verify(scope, proposal.claims, proposal.as_of, {
    assertActive: () => {allowed(principal); assertTaskActive();},
    ...(proposal.target_type === 'relation' ? {relationTemplate: getGroundingRule(scope.tenantId, proposal.grounding_rule_id!)?.template} : {}),
  }); }
  catch { return transaction(() => hold(changeId, scope, { rule_version: 'fact-gate@1.0.0', claims: [] }, ['VERIFIER_UNAVAILABLE'])); }
  if (proposal.target_type === 'source') return verifyAndApplySource(principal, scope, changeId, proposal, verification);
  if (grounding) return verifyAndApplyStructured(principal, scope, changeId, proposal as Proposal & StructuredProposal, verification, grounding);
  return transaction((db) => {
    try { allowed(principal); assertTaskActive(); } catch (error) { return hold(changeId, scope, verification, [error instanceof TaskRuntimeError ? 'TASK_CANCELLED' : 'AUTHORIZATION_CHANGED']); }
    let before: Row | null;
    try { before = targetPage(scope, proposal); } catch { return hold(changeId, scope, verification, ['TARGET_UNAVAILABLE']); }
    if (before && (knowledgeRevision(before) !== proposal.base_revision || before.status === 'pending_approval')) return hold(changeId, scope, verification, ['TARGET_REVISION_CHANGED']);
    let bundled:ReturnType<typeof prepareWiki>;
    try { bundled=prepareWiki(); } catch(error) {
      if (!(error instanceof BundledPackReviewError)) throw error;
      return hold(changeId,scope,verification,[error.code]);
    }
    if (bundled && !bundled.coverage.passed) return hold(changeId,scope,{...verification,coverage:bundled.coverage},['BUNDLED_WIKI_UNGROUNDED_TEXT']);
    if (!verification.passed) return hold(changeId, scope, verification);
    // Verify again inside the write transaction. External/model checks never grant write authority on their own.
    // An omitted as_of means current evidence, including time elapsed during verification.
    const current = recheckFactVerification(scope, proposal.claims, verification, proposal.as_of);
    if (!current.passed || JSON.stringify(current.sources) !== JSON.stringify(verification.sources)) return hold(changeId, scope, current, ['SOURCE_CHANGED_DURING_VERIFICATION']);
    const sourceTitles = current.sources.map((source) => (db.prepare('SELECT title FROM documents WHERE tenant_id = ? AND id = ?')
      .get(scope.tenantId, source.document_id) as Row).title as string);
    const title = bundled?.content.title || proposal.title || before?.title || sourceTitles[0];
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
    const sourceSnapshot = JSON.stringify({ change_id: changeId, rule_version: current.rule_version, sources: current.sources,
      ...(bundled ? {bundled_update:{pack_key:bundled.plan.pack_key,entry_key:bundled.plan.entry_key,baseline_hash:bundled.plan.baseline_hash,available_hash:bundled.plan.available_hash}} : {}) });
    const summary = bundled?.content.summary || `${proposal.as_of ? `${proposal.as_of.slice(0, 10)} 기준: ` : ''}${proposal.claims[0].text}`;
    const body = bundled?.body || { ...(proposal.as_of ? { as_of: proposal.as_of } : {}), sections: [...(proposal.as_of ? [`기준 시점: ${proposal.as_of.slice(0, 10)}`] : []), ...proposal.claims.map((claim) => claim.text)] };
    if (before) pageSnapshot(scope, before);
    db.prepare(`INSERT INTO materialized_pages (id,tenant_id,page_type,slug,title,summary,body_json,evidence_ids_json,generator_version,source_snapshot,stale,status,security_label,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,0,'published',?,?,?) ON CONFLICT(id) DO UPDATE SET title=excluded.title,summary=excluded.summary,body_json=excluded.body_json,
      evidence_ids_json=excluded.evidence_ids_json,generator_version=excluded.generator_version,source_snapshot=excluded.source_snapshot,stale=0,status='published',security_label=excluded.security_label,updated_at=excluded.updated_at`)
      .run(pageId, scope.tenantId, proposal.target_type, before?.slug || `verified-${pageId}`, title, summary,
        JSON.stringify(body), JSON.stringify(evidenceIds), 'verified-change@1.0.0', sourceSnapshot, security, before?.created_at || now, now);
    const after = db.prepare('SELECT * FROM materialized_pages WHERE id = ?').get(pageId) as Row;
    pageSnapshot(scope, after);
    if (bundled) recordBundledWikiChange(principal,scope,changeId,bundled,after);
    db.prepare("UPDATE knowledge_changes SET target_id=?,status='applied',verification_json=?,before_json=?,after_json=?,applied_revision=?,updated_at=? WHERE id=?")
      .run(pageId, JSON.stringify(current), before ? JSON.stringify(before) : null, JSON.stringify(after), knowledgeRevision(after), now, changeId);
    appendAudit({ tenantId: scope.tenantId, principalId: scope.principalId, action: 'knowledge.change.auto_apply', resourceType: 'knowledge_change', resourceId: changeId,
      correlationId: changeId, details: { target_id: pageId, rule_version: current.rule_version, evidence_ids: evidenceIds, connection_id: principal.agent?.connectionId || null } });
    syncKnowledgePacksForEvidence(scope.tenantId, evidenceIds);
    invalidateSearchCache();
    return serialize(db.prepare('SELECT * FROM knowledge_changes WHERE id=?').get(changeId) as Row, scope);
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
export async function rollbackKnowledgeChange(principal: Principal, scope: EffectiveScope, changeId: string): Promise<Row> {
  allowed(principal);
  if (principal.agent) throw new KnowledgeChangeError('HUMAN_REVIEW_REQUIRED', '변경 복구는 지식 관리 화면에서 요청하세요.', 403);
  if (getKnowledgeChange(principal, scope, changeId).target_type === 'source') return rollbackSourceChange(principal, scope, changeId);
  if (getKnowledgeChange(principal, scope, changeId).target_type === 'entity') return rollbackEntityChange(principal,scope,changeId);
  if (structuredType(getKnowledgeChange(principal, scope, changeId).target_type)) return rollbackStructuredChange(principal, scope, changeId);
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
    rollbackBundledWikiChange(scope,changeId);
    db.prepare("UPDATE knowledge_changes SET status='rolled_back',updated_at=? WHERE id=?").run(nowIso(), changeId);
    appendAudit({ tenantId: scope.tenantId, principalId: scope.principalId, action: 'knowledge.change.rollback', resourceType: 'knowledge_change', resourceId: changeId, correlationId: changeId });
    syncKnowledgePacksForEvidence(scope.tenantId, JSON.parse(current.evidence_ids_json)); invalidateSearchCache();
    return serialize(db.prepare('SELECT * FROM knowledge_changes WHERE id=?').get(changeId) as Row, scope);
  });
}

function sourceSnapshotReadable(scope: EffectiveScope, documentId: string, historicalLabel?: string): boolean {
  const doc = getDb().prepare('SELECT * FROM documents WHERE tenant_id=? AND id=?').get(scope.tenantId, documentId) as Row | undefined;
  return Boolean(doc && AuthorizationService.canRead(scope, {tenantId: scope.tenantId, collectionId: doc.collection_id, projectId: doc.project_id,
    securityLabel: doc.security_label, resourceType: 'document', resourceId: doc.id}, 0, true)
    && (!historicalLabel || AuthorizationService.canRead(scope, {tenantId: scope.tenantId, securityLabel: historicalLabel})));
}
function sourceSnapshot(scope: EffectiveScope, documentId: string): Row {
  if (!sourceSnapshotReadable(scope, documentId)) throw new KnowledgeChangeError('RESOURCE_NOT_FOUND', '변경할 원문을 찾을 수 없습니다.', 404);
  const db = getDb(), doc = db.prepare('SELECT * FROM documents WHERE tenant_id=? AND id=?').get(scope.tenantId, documentId) as Row;
  const version = db.prepare('SELECT id AS version_id,version,normalized_content FROM document_versions WHERE tenant_id=? AND document_id=? AND version=?')
    .get(scope.tenantId, documentId, doc.current_version) as Row | undefined;
  const fragments = version && db.prepare('SELECT security_label FROM fragments WHERE tenant_id=? AND version_id=?').all(scope.tenantId, version.version_id);
  if (doc.status === 'deleted' || !version || fragments?.some(fragment => !AuthorizationService.canRead(scope, {tenantId: scope.tenantId, securityLabel: String(fragment.security_label)}))) {
    throw new KnowledgeChangeError('RESOURCE_NOT_FOUND', '변경할 원문을 찾을 수 없습니다.', 404);
  }
  const provenance = db.prepare('SELECT * FROM source_provenance WHERE tenant_id=? AND version_id=?').get(scope.tenantId, version.version_id);
  return {...doc, ...version, provenance: provenance || null};
}
class SourceChangeHold extends Error {
  constructor(readonly verification: FactVerification, readonly reasons: string[]) { super(reasons[0] || 'SOURCE_VERIFICATION_HELD'); }
}
function prepareSourceChange(principal: Principal, scope: EffectiveScope, proposal: Proposal, verification: FactVerification) {
  const stop = (...reasons: string[]): never => { throw new SourceChangeHold(verification, reasons); };
  try {allowed(principal); assertTaskActive();} catch (error) {stop(error instanceof TaskRuntimeError ? 'TASK_CANCELLED' : 'AUTHORIZATION_CHANGED');}
  let before: Row | null;
  try {before = targetPage(scope, proposal);} catch {return stop('TARGET_UNAVAILABLE');}
  if (before && knowledgeRevision(before) !== proposal.base_revision) stop('TARGET_REVISION_CHANGED');
  if (!verification.passed) stop();
  const current = recheckFactVerification(scope, proposal.claims, verification, proposal.as_of);
  if (!current.passed || JSON.stringify(current.sources) !== JSON.stringify(verification.sources)) throw new SourceChangeHold(current, ['SOURCE_CHANGED_DURING_VERIFICATION']);
  const db = getDb(), collectionId = before?.collection_id || proposal.collection_id!, projectId = before?.project_id || proposal.project_id;
  const collection = db.prepare('SELECT id FROM collections WHERE tenant_id=? AND id=?').get(scope.tenantId, collectionId);
  if (!collection || !AuthorizationService.canRead(scope, {tenantId: scope.tenantId, collectionId, projectId, securityLabel: 'public'})) stop('TARGET_UNAVAILABLE');
  if (before && db.prepare('SELECT 1 FROM connector_items WHERE tenant_id=? AND document_id=? LIMIT 1').get(scope.tenantId, before.id)) stop('TARGET_MANAGED_BY_CONNECTOR');
  if (before && current.sources.some(source => source.document_id === before.id)) stop('SELF_REFERENTIAL_SOURCE');
  const documents = current.sources.map(source => db.prepare('SELECT title,security_label FROM documents WHERE tenant_id=? AND id=?').get(scope.tenantId, source.document_id) as Row);
  const title = proposal.title || before?.title || documents[0].title;
  if (title !== before?.title && !documents.some(doc => doc.title === title) && !proposal.claims.some(claim => claim.text === title)) stop('TITLE_NOT_GROUNDED');
  const labels = ['public', 'internal', 'confidential', 'restricted'];
  const proofLabels = current.sources.flatMap(source => {
    const row = db.prepare(`SELECT e.security_label AS evidence_label,f.security_label AS fragment_label FROM evidence e
      JOIN fragments f ON f.tenant_id=e.tenant_id AND f.id=e.fragment_id WHERE e.tenant_id=? AND e.id=?`).get(scope.tenantId, source.evidence_id) as Row;
    return [row.evidence_label, row.fragment_label];
  });
  const security = labels[Math.max(0, ...[before?.security_label, ...documents.map(doc => doc.security_label), ...proofLabels].map(label => labels.indexOf(label)))] as SecurityLabel;
  return {before, current, title, security, collectionId, projectId};
}
async function verifyAndApplySource(principal: Principal, scope: EffectiveScope, changeId: string, proposal: Proposal, verification: FactVerification): Promise<Row> {
  try {
    const prepared = prepareSourceChange(principal, scope, proposal, verification), documentId = prepared.before?.id || id('doc');
    const content = `# ${prepared.title}\n\n${proposal.as_of ? `기준 시점: ${proposal.as_of}\n\n` : ''}${proposal.claims.map(claim => claim.text).join('\n\n')}`;
    quotaService.enforceStorage(scope.tenantId, Buffer.byteLength(content) * 2);
    const signature = (value: ReturnType<typeof prepareSourceChange>) => JSON.stringify([value.before && knowledgeRevision(value.before), value.title, value.security, value.collectionId, value.projectId, value.current.sources]);
    const initialSignature = signature(prepared);
    let current = prepared.current;
    await ingestDocument({tenantId: scope.tenantId, principalId: scope.principalId, actingPrincipal: principal, accessScope: scope,
      documentId, expectedVersion: prepared.before?.current_version, collectionId: prepared.collectionId, projectId: prepared.projectId || undefined,
      title: prepared.title, filename: 'verified-source.md', mimeType: 'text/markdown', securityLabel: prepared.security, buffer: Buffer.from(content),
      forceVersion: true, reviewTarget: true, allowRestore: false,
      provenance: {actorKind: principal.agent ? 'agent' : 'human', contentOrigin: 'ai_generated', derivedFrom: current.sources.map(source => `pkp://document/${source.document_id}/version/${source.version}`)},
      commit: {check: () => {
        const state = getDb().prepare('SELECT status FROM knowledge_changes WHERE id=?').get(changeId);
        if (state?.status !== 'verifying') throw new KnowledgeChangeError('CHANGE_ALREADY_FINISHED', '이미 처리된 제안입니다.', 409);
        const refreshed = prepareSourceChange(principal, scope, proposal, verification);
        if (signature(refreshed) !== initialSignature) throw new SourceChangeHold(refreshed.current, ['SOURCE_CHANGED_DURING_VERIFICATION']);
        current = refreshed.current;
      }, record: result => {
        recordVerifiedSource({tenantId: scope.tenantId, documentId, versionId: result.versionId, changeId, asOf: proposal.as_of, sources: current.sources});
        const after = sourceSnapshot(scope, documentId), at = nowIso();
        getDb().prepare("UPDATE knowledge_changes SET target_id=?,status='applied',verification_json=?,before_json=?,after_json=?,applied_revision=?,updated_at=? WHERE id=?")
          .run(documentId, JSON.stringify(current), prepared.before ? JSON.stringify(prepared.before) : null, JSON.stringify(after), knowledgeRevision(after), at, changeId);
        appendAudit({tenantId: scope.tenantId, principalId: scope.principalId, action: 'knowledge.change.auto_apply', resourceType: 'knowledge_change', resourceId: changeId,
          correlationId: changeId, details: {target_type: 'source', target_id: documentId, document_version: after.current_version, rule_version: current.rule_version,
            evidence_ids: current.sources.map(source => source.evidence_id), connection_id: principal.agent?.connectionId || null}});
      }} });
    return getKnowledgeChange(principal, scope, changeId);
  } catch (error) {
    if (getDb().prepare('SELECT status FROM knowledge_changes WHERE id=?').get(changeId)?.status !== 'verifying') return getKnowledgeChange(principal, scope, changeId);
    const reasons = error instanceof SourceChangeHold ? error.reasons : [error instanceof IngestError ? error.code : 'SOURCE_WRITE_FAILED'];
    return transaction(() => hold(changeId, scope, error instanceof SourceChangeHold ? error.verification : verification, reasons));
  }
}

const sourceRollbacks = new Map<string, Promise<Row>>();
async function rollbackSourceChange(principal: Principal, scope: EffectiveScope, changeId: string): Promise<Row> {
  const response = () => {allowed(principal); return getKnowledgeChange(principal, scope, changeId);};
  if (sourceRollbacks.has(changeId)) {await sourceRollbacks.get(changeId)!; return response();}
  const run = async () => {
    const change = getKnowledgeChange(principal, scope, changeId);
    if (change.status === 'rolled_back') return change;
    if (change.status !== 'applied') throw new KnowledgeChangeError('CHANGE_NOT_APPLIED', '반영된 변경만 복구할 수 있습니다.', 409);
    const check = () => {
      allowed(principal);
      const current = sourceSnapshot(scope, change.target_id);
      if (knowledgeRevision(current) !== change.applied_revision) throw new KnowledgeChangeError('ROLLBACK_CONFLICT', '반영 후 다른 편집이나 출처 검토가 있습니다. 현재 내용을 먼저 검토하세요.', 409);
      if (change.before && !sourceSnapshotReadable(scope, change.target_id, change.before.security_label)) throw new KnowledgeChangeError('RESOURCE_NOT_FOUND', '복구할 원문에 접근할 수 없습니다.', 404);
      return current;
    };
    check();
    const record = (versionId?: string) => {
      if (change.before && versionId) copyVerifiedSource(scope.tenantId, change.before.version_id, versionId, changeId);
      getDb().prepare("UPDATE knowledge_changes SET status='rolled_back',updated_at=? WHERE id=?").run(nowIso(), changeId);
      appendAudit({tenantId: scope.tenantId, principalId: scope.principalId, action: 'knowledge.change.rollback', resourceType: 'knowledge_change', resourceId: changeId,
        correlationId: changeId, details: {target_type: 'source', target_id: change.target_id, restored_version_id: versionId || null}});
    };
    if (!change.before) transaction(() => {
      check(); deleteDocumentCascade({tenantId: scope.tenantId, principalId: scope.principalId, documentId: change.target_id, correlationId: changeId}); record();
    });
    else {
      const old = change.before, stored = getDb().prepare('SELECT object_path,content_hash FROM document_versions WHERE tenant_id=? AND document_id=? AND id=?').get(scope.tenantId, old.id, old.version_id) as Row | undefined;
      if (!stored || stored.content_hash !== old.content_hash) throw new KnowledgeChangeError('ROLLBACK_SOURCE_UNAVAILABLE', '복구할 원문 버전을 찾을 수 없습니다.', 409);
      const {adapterRegistry} = await import('./adapters.js'), store = adapterRegistry.resolve('objectStore'), bytes = store.read(stored.object_path);
      if (sha256(bytes) !== old.content_hash) throw new KnowledgeChangeError('ROLLBACK_SOURCE_UNAVAILABLE', '보존된 원문 파일의 해시가 일치하지 않습니다.', 409);
      const origin = old.provenance;
      await ingestDocument({tenantId: scope.tenantId, principalId: scope.principalId, actingPrincipal: principal, accessScope: scope,
        documentId: old.id, expectedVersion: change.after.current_version, title: old.title, collectionId: old.collection_id, projectId: old.project_id || undefined,
        filename: path.basename(stored.object_path), mimeType: old.mime_type, securityLabel: old.security_label, buffer: bytes, forceVersion: true, reviewTarget: true, allowRestore: false,
        provenance: {actorKind: 'human', contentOrigin: origin?.content_origin || 'unknown', originalUrl: origin?.original_url || undefined,
          derivedFrom: origin ? JSON.parse(origin.derived_from_json) : []}, commit: {check, record: result => record(result.versionId)} });
    }
    invalidateSearchCache();
    return serialize(getDb().prepare('SELECT * FROM knowledge_changes WHERE id=?').get(changeId) as Row, scope);
  };
  const promise = run().finally(() => sourceRollbacks.delete(changeId)); sourceRollbacks.set(changeId, promise);
  await promise; return response();
}

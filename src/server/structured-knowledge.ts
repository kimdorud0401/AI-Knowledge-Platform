import type { EffectiveScope, Principal } from '../shared/types.js';
import { getDb, transaction, prepareRead } from './db.js';
import { id, nowIso, sha256 } from './id.js';
import { canonicalJson } from './supplychain.js';
import { AuthorizationService } from './authz.js';
import { appendAudit } from './audit.js';
import { getEffectiveOntology, validateOntologyPayload } from './ontology.js';
import { entityReadableForReview, evidenceReadableForReview, evidenceVisible, prefetchEvidenceVisibility } from './knowledge-visibility.js';
import {entityIdentityKind} from '../shared/entity-identity.js';
import {registeredEntityCurrent,identityEvidenceBound} from './entity-identities.js';
import {ONTOLOGY_AUTO_RELATION_EXTRACTOR_VERSION} from './ontology-auto-state.js';
import { config } from './config.js';
import { getActiveLocalAccount } from './local-auth.js';
import {memoKnowledgeRead,memoKnowledgeProof,snapshotReadAllowed} from './knowledge-read.js';
import type { FactVerification, ProposedClaim } from './fact-verifier.js';
import {RELATION_CONTEXT_POLICY, relationContextIndependent} from './relation-context.js';

type Row = Record<string, any>;
export type StructuredType = 'statement' | 'relation';
export interface GroundingRule {
  id: string; target_type: StructuredType; predicate: string; template: string;
  package_id: string | null; cardinality: 'one' | 'many'; enabled: boolean; revision: string; builtin: boolean;
}
export interface StructuredProposal {
  target_type: StructuredType; target_id?: string; base_revision?: string; claims: ProposedClaim[]; as_of?: string;
  grounding_rule_id: string; grounding_rule_revision: string;
  statement?: {subject_id: string; predicate: string; object_text: string};
  relation?: {source_id: string; type: string; target_id: string};
}
export class StructuredKnowledgeError extends Error {
  constructor(public readonly code: string, message: string, public readonly status = 400) {super(message);}
}
export const structuredType = (type: string): type is StructuredType => type === 'statement' || type === 'relation';
const digest = (value: unknown) => sha256(canonicalJson(value));
const normalized = (text: string) => text.normalize('NFKC').replace(/\s+/gu, ' ').trim();
// Fixed server-owned mappings express direction explicitly. An Agent cannot supply its own rendering.
const coreTemplates: Record<string, string[]> = {
  OWNED_BY: ['{subject} is owned by {object}.', '{subject}의 소유자는 {object}이다.'],
  TECH_LED_BY: ['{subject} is technically led by {object}.', '{subject}의 기술 책임자는 {object}이다.'],
  USES: ['{subject} uses {object}.', '{subject}은 {object}을 사용한다.', '{subject}는 {object}를 사용한다.'],
  HAS_RISK: ['{subject} has risk {object}.', '{subject}의 위험은 {object}이다.'],
  GOVERNS: ['{subject} governs {object}.'], SELECTS: ['{subject} selects {object}.'],
  CONSTRAINS: ['{subject} constrains {object}.'], REALIZED_BY: ['{subject} is realized by {object}.'],
  BUILDS: ['{subject} builds {object}.'], DEPENDS_ON: ['{subject} depends on {object}.', '{subject}는 {object}에 의존한다.', '{subject}은 {object}에 의존한다.'],
  PART_OF: ['{subject} is part of {object}.', '{subject}는 {object}의 일부이다.', '{subject}은 {object}의 일부이다.'],
  REFERENCES: ['{subject} references {object}.', '{subject}는 {object}를 참조한다.', '{subject}은 {object}을 참조한다.'],
};
function builtins(): GroundingRule[] {
  return Object.entries(coreTemplates).flatMap(([predicate, templates]) => templates.map((template, index) => {
    const rule = {id: `core:${predicate}:${index + 1}`, target_type: 'relation' as const, predicate, template,
      package_id: null, cardinality: 'many' as const, enabled: true, builtin: true};
    return {...rule, revision: digest(rule)};
  }));
}
function serializeRule(row: Row): GroundingRule {
  return {id: row.id, target_type: row.target_type, predicate: row.predicate, template: row.template,
    package_id: row.package_id, cardinality: row.cardinality, enabled: Boolean(row.enabled), builtin: false, revision: digest(row)};
}
export function getGroundingRule(tenantId: string, ruleId: string): GroundingRule | null {
  return memoKnowledgeRead(tenantId,'grounding-rule',ruleId,()=>getGroundingRuleUncached(tenantId,ruleId));
}
function getGroundingRuleUncached(tenantId: string, ruleId: string): GroundingRule | null {
  const builtin = ruleId.startsWith('core:') ? builtins().find(rule => rule.id === ruleId) : undefined;
  if (builtin) return builtin;
  const row = prepareRead('SELECT * FROM knowledge_grounding_rules WHERE tenant_id=? AND id=?').get(tenantId, ruleId) as Row | undefined;
  return row ? serializeRule(row) : null;
}
export function listGroundingRules(scope: EffectiveScope): {rules: GroundingRule[]} {
  const rules = prepareRead('SELECT * FROM knowledge_grounding_rules WHERE tenant_id=? ORDER BY created_at,id').all(scope.tenantId) as Row[];
  return {rules: [...builtins(), ...rules.filter(row => !row.package_id || packageReadable(scope, row.package_id)).map(serializeRule)]};
}
function packageReadable(scope: EffectiveScope, packageId: string): boolean {
  const row = prepareRead('SELECT collection_id,status FROM ontology_packs WHERE tenant_id=? AND id=?').get(scope.tenantId, packageId) as Row | undefined;
  return Boolean(row && row.status === 'active' && (!row.collection_id || scope.pushdown.collectionIds.includes(row.collection_id)));
}
function assertRuleReviewer(principal: Principal, scope: EffectiveScope) {
  if (principal.agent || principal.tenantId !== scope.tenantId || principal.principalId !== scope.principalId
    || !principal.roles.some(role => ['knowledge-curator','knowledge-admin','admin','platform-admin'].includes(role))) {
    throw new StructuredKnowledgeError('GROUNDING_REVIEWER_REQUIRED', '문장과 관계의 대응 규칙은 지식 관리자가 검토해야 합니다.', 403);
  }
  if (config.authMode === 'local') {
    const current = getActiveLocalAccount(principal.tenantId, principal.principalId);
    if (!current || AuthorizationService.resolveScope(current).aclFingerprint !== scope.aclFingerprint) {
      throw new StructuredKnowledgeError('KNOWLEDGE_AUTHORIZATION_CHANGED', '현재 계정 권한으로 다시 요청하세요.', 403);
    }
  }
}
/** A rule review authorizes a meaning-to-tuple mapping, not any individual fact or source. */
export function saveGroundingRule(principal: Principal, scope: EffectiveScope, input: Row, ruleId?: string): GroundingRule {
  assertRuleReviewer(principal, scope);
  if (!input || typeof input !== 'object' || Array.isArray(input)
    || Object.keys(input).some(key => !['target_type','predicate','template','package_id','cardinality','reason','revision','enabled'].includes(key))
    || !structuredType(input.target_type) || typeof input.predicate !== 'string' || !input.predicate.trim() || input.predicate.length > 100
    || typeof input.template !== 'string' || input.template.length > 1000 || /[\r\n]/u.test(input.template)
    || (input.template.match(/\{subject\}/gu) || []).length !== 1 || (input.template.match(/\{object\}/gu) || []).length !== 1
    || /[{}]/u.test(input.template.replace('{subject}', '').replace('{object}', ''))
    || input.template.replace('{subject}', '').replace('{object}', '').trim().length < 2
    || !['one','many'].includes(input.cardinality) || typeof input.reason !== 'string' || input.reason.trim().length < 5 || input.reason.length > 2000
    || input.package_id != null && (typeof input.package_id !== 'string' || !packageReadable(scope, input.package_id))
    || input.enabled !== undefined && typeof input.enabled !== 'boolean') {
    throw new StructuredKnowledgeError('INVALID_GROUNDING_RULE', '종류·서술어·문장 형식·판단 근거를 확인하세요. 문장에는 {subject}와 {object}가 한 번씩 필요합니다.');
  }
  const ontology = getEffectiveOntology(scope.tenantId, input.package_id || undefined);
  const definitions = input.target_type === 'relation' ? ontology.relation_types : ontology.properties;
  if (!definitions.some(item => (typeof item === 'string' ? item : item.name ?? item.id ?? item.type ?? item.relation_type ?? item.property) === input.predicate.trim())) {
    throw new StructuredKnowledgeError('GROUNDING_PREDICATE_UNDECLARED', '현재 온톨로지에 등록된 관계 또는 속성을 선택하세요.', 422);
  }
  return transaction(db => {
    const before = ruleId ? getGroundingRule(scope.tenantId, ruleId) : null;
    if (ruleId && (!before || before.builtin)) throw new StructuredKnowledgeError('RESOURCE_NOT_FOUND', '수정할 사용자 규칙을 찾을 수 없습니다.', 404);
    if (before && before.revision !== input.revision) throw new StructuredKnowledgeError('GROUNDING_REVISION_CONFLICT', '규칙이 변경되었습니다. 다시 조회하세요.', 409);
    const nextId = ruleId || id('grounding'), at = nowIso();
    db.prepare(`INSERT INTO knowledge_grounding_rules(id,tenant_id,target_type,predicate,template,package_id,cardinality,enabled,reviewed_by,reason,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET target_type=excluded.target_type,predicate=excluded.predicate,template=excluded.template,
      package_id=excluded.package_id,cardinality=excluded.cardinality,enabled=excluded.enabled,reviewed_by=excluded.reviewed_by,reason=excluded.reason,updated_at=excluded.updated_at`)
      .run(nextId, scope.tenantId, input.target_type, input.predicate.trim(), normalized(input.template), input.package_id || null, input.cardinality,
        input.enabled === false ? 0 : 1, principal.principalId, input.reason.trim(), at, at);
    const after = getGroundingRule(scope.tenantId, nextId)!;
    appendAudit({tenantId: scope.tenantId, principalId: scope.principalId, action: 'knowledge.grounding.review', resourceType: 'grounding_rule',
      resourceId: nextId, correlationId: id('trc'), details: {before, after, reason: input.reason.trim()}});
    return after;
  });
}
export function parseStructuredProposal(input: Row): Pick<StructuredProposal, 'statement' | 'relation' | 'grounding_rule_id' | 'grounding_rule_revision'> {
  const target = input.target_type, value = input[target];
  const fields = target === 'statement' ? ['subject_id','predicate','object_text'] : ['source_id','type','target_id'];
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !fields.includes(key))
    || fields.some(key => typeof value[key] !== 'string' || !value[key].trim() || value[key].length > (key === 'object_text' ? 2000 : 150))
    || input[target === 'statement' ? 'relation' : 'statement'] !== undefined
    || typeof input.grounding_rule_id !== 'string' || !input.grounding_rule_id || input.grounding_rule_id.length > 150
    || typeof input.grounding_rule_revision !== 'string' || !/^[a-f0-9]{64}$/u.test(input.grounding_rule_revision)
    || input.claims.length !== 1 || input.title !== undefined) {
    throw new StructuredKnowledgeError('INVALID_STRUCTURED_PROPOSAL', '사실·관계 변경에는 하나의 주장, 구조화된 값, 검토된 문장 규칙과 버전이 필요합니다.');
  }
  return {grounding_rule_id: input.grounding_rule_id, grounding_rule_revision: input.grounding_rule_revision, [target]: {...value}};
}

function payload(row: Row, type: StructuredType): Row {
  const value = type === 'statement' ? {subject_id: row.subject_id, predicate: row.predicate, object_text: row.object_text, knowledge_type: row.knowledge_type,
    evidence_ids: JSON.parse(row.evidence_ids_json || '[]')} : {source_id: row.source_id, type: row.type, target_id: row.target_id, label: row.label, evidence_id: row.evidence_id};
  return {...value, valid_from: row.valid_from, valid_to: row.valid_to, security_label: row.security_label, confidence: row.confidence};
}
function bindings(proposal: StructuredProposal): string[] {
  return proposal.target_type === 'statement' ? [proposal.statement!.subject_id] : [proposal.relation!.source_id, proposal.relation!.target_id];
}
const entityRevision = (row: Row) => {
  // The additive properties column must not revoke legacy proofs for unchanged
  // entities. Nonempty properties remain part of the binding revision.
  const value={...row};
  if(value.properties_json==='{}') delete value.properties_json;
  return digest(value);
};
// Compare the same normalized labels used to render the claim. Derive collection
// from the document, not by splitting external IDs that may contain delimiters.
const nameKey = (row: Row) => JSON.stringify([row.project_id || null, normalized(row.name)]);
function homonyms(tenantId: string) {
  return memoKnowledgeRead(tenantId, 'structured-homonyms', null, () => {
    const rows = prepareRead(`SELECT n.id,n.name,n.project_id,d.collection_id FROM entities n
      LEFT JOIN evidence e ON e.tenant_id=n.tenant_id AND e.id=n.evidence_id
      LEFT JOIN documents d ON d.tenant_id=n.tenant_id AND d.id=CASE WHEN n.type='Document' THEN n.external_id ELSE e.document_id END
      WHERE n.tenant_id=? AND n.status IN ('published','approved','validated')`).all(tenantId);
    const groups = new Map<string, Row[]>();
    for (const row of rows) {
      const key = nameKey(row), group = groups.get(key);
      if (group) group.push(row);
      else groups.set(key, [row]);
    }
    for (const [key,group] of groups) if (group.length < 2) groups.delete(key);
    return groups;
  });
}

function ambiguityReason(tenantId: string, entities: Row[], scope?: EffectiveScope) {
  const unregistered = entities.filter(entity => entityIdentityKind(entity) !== 'instance');
  if (!unregistered.length) return;
  const groups = homonyms(tenantId);
  let ambiguous = false;
  for (const entity of unregistered) {
    const peers = groups.get(nameKey(entity));
    const self = peers?.find(row => row.id === entity.id);
    if (!peers || !self) continue;
    for (const peer of peers) {
      // Unknown collection on a legacy row cannot rule out a collision.
      if (peer.id === self.id || self.collection_id && peer.collection_id && self.collection_id !== peer.collection_id) continue;
      ambiguous = true;
      if (!scope) return 'STRUCTURED_ENTITY_UNAVAILABLE';
      const other = prepareRead('SELECT * FROM entities WHERE tenant_id=? AND id=?').get(tenantId,peer.id);
      if (other && entityReadableForReview(scope,other)) return 'STRUCTURED_ENTITY_AMBIGUOUS';
    }
  }
  return ambiguous ? 'STRUCTURED_ENTITY_UNAVAILABLE' : undefined;
}

// Holds may be read by another curator or after an ACL change.
export function currentBindingIssue(scope: EffectiveScope, ids: string[]) {
  const entities = ids.map(id => prepareRead('SELECT * FROM entities WHERE tenant_id=? AND id=?').get(scope.tenantId,id));
  if (entities.some(entity => !entity || !entityReadableForReview(scope,entity))) return 'STRUCTURED_ENTITY_UNAVAILABLE';
  return ambiguityReason(scope.tenantId,entities as Row[],scope);
}

export function readableBindingReasons(scope: EffectiveScope, ids: string[], reasons: string[]): string[] {
  if (!reasons.includes('STRUCTURED_ENTITY_AMBIGUOUS') || currentBindingIssue(scope,ids) === 'STRUCTURED_ENTITY_AMBIGUOUS') return reasons;
  return reasons.map(code => code === 'STRUCTURED_ENTITY_AMBIGUOUS' ? 'STRUCTURED_ENTITY_UNAVAILABLE' : code);
}

export interface StructuredVerification {
  passed: boolean; reasons: string[]; rule?: GroundingRule; ontology_revision?: string; bindings: Array<{id: string; revision: string}>; rendered?: string;
}
export function verifyStructuredProposal(scope: EffectiveScope, proposal: StructuredProposal): StructuredVerification {
  const result: StructuredVerification = {passed: false, reasons: [], bindings: []};
  const rule = getGroundingRule(scope.tenantId, proposal.grounding_rule_id);
  const value = proposal[proposal.target_type]! as Row, predicate = proposal.target_type === 'statement' ? value.predicate : value.type;
  if (!rule || !rule.enabled || rule.target_type !== proposal.target_type || rule.predicate !== predicate || rule.revision !== proposal.grounding_rule_revision
    || rule.package_id && !packageReadable(scope, rule.package_id)) {result.reasons.push('GROUNDING_RULE_UNAVAILABLE'); return result;}
  result.rule = rule;
  const ontology = getEffectiveOntology(scope.tenantId, rule.package_id || undefined);
  result.ontology_revision = digest(ontology);
  const entities = bindings(proposal).map(entityId => prepareRead('SELECT * FROM entities WHERE tenant_id=? AND id=?').get(scope.tenantId, entityId) as Row | undefined);
  if (entities.some(entity => !entity || !entityReadableForReview(scope, entity))) {result.reasons.push('STRUCTURED_ENTITY_UNAVAILABLE'); return result;}
  const rows = entities as Row[];
  if(rows.some(row=>entityIdentityKind(row)==='unresolved')) result.reasons.push('ENTITY_IDENTITY_UNRESOLVED');
  if(rows.some(row=>!identityEvidenceBound(row,proposal.claims[0].evidence.map(anchor=>anchor.evidence_id))))result.reasons.push('ENTITY_MENTION_MAPPING_UNPROVEN');
  result.bindings = rows.map(entity => ({id: entity.id, revision: entityRevision(entity)}));
  const ambiguity = ambiguityReason(scope.tenantId,rows,scope);
  if (ambiguity) result.reasons.push(ambiguity);
  const subject = normalized(rows[0].name), object = normalized(proposal.target_type === 'statement' ? value.object_text : rows[1].name);
  // Slot values cannot add a second sentence, a condition or a second relation to a reviewed grammar.
  if ([subject, object].some(text => !text || /[\r\n{}!?;。]/u.test(text) || /(?<!\d)\.|\.(?!\d)/u.test(text)) || subject === object) result.reasons.push('STRUCTURED_BINDING_AMBIGUOUS');
  result.rendered = rule.template.replace('{subject}', () => subject).replace('{object}', () => object);
  if (normalized(proposal.claims[0].text) !== normalized(result.rendered)) result.reasons.push('STRUCTURED_MEANING_MISMATCH');
  const evidenceIds = proposal.claims[0].evidence.map(anchor => anchor.evidence_id);
  if (!validateOntologyPayload(scope.tenantId, {[proposal.target_type]: {...value, evidence_ids: evidenceIds}}, rule.package_id || undefined).valid) result.reasons.push('STRUCTURED_ONTOLOGY_INVALID');
  if (proposal.target_type === 'statement' && !ontology.properties.some(item => (typeof item === 'string' ? item : item.name ?? item.id ?? item.property) === predicate)) result.reasons.push('STRUCTURED_ONTOLOGY_INVALID');
  // Existing facts are never silently replaced. Disagreement remains a review item, with its old version intact.
  const candidates = proposal.target_type === 'statement'
    ? prepareRead(`SELECT * FROM statements WHERE tenant_id=? AND subject_id=? AND predicate=? AND knowledge_status IN ('approved','published','validated') AND superseded=0`).all(scope.tenantId, value.subject_id, predicate) as Row[]
    : prepareRead(`SELECT * FROM relations WHERE tenant_id=? AND source_id=? AND type=? AND status IN ('approved','published','validated') AND superseded=0`).all(scope.tenantId, value.source_id, predicate) as Row[];
  for (const candidate of candidates) {
    const instant = proposal.as_of || nowIso();
    if (candidate.valid_from && candidate.valid_from > instant || candidate.valid_to && candidate.valid_to < instant) continue;
    const state = structuredState(candidate, proposal.target_type);
    // An expired proof can be replaced explicitly. A user edit or changed grammar is not permission to overwrite a conflicting value.
    if (candidate.id === proposal.target_id && state?.stale && ['SOURCE_CHANGED','SOURCE_TIME_CHANGED','SOURCE_TRUST_CHANGED'].includes(state.reason || '')) continue;
    const different = proposal.target_type === 'statement' ? normalized(candidate.object_text) !== object : candidate.target_id !== value.target_id;
    if (candidate.id !== proposal.target_id && !different) result.reasons.push('STRUCTURED_FACT_EXISTS');
    if (different && (rule.cardinality === 'one' || candidate.id === proposal.target_id)) result.reasons.push('STRUCTURED_FACT_CONFLICT');
  }
  result.reasons = [...new Set(result.reasons)]; result.passed = !result.reasons.length; return result;
}

export function structuredEvidenceIds(row: Row): string[] {
  try {
    const ids = row.evidence_ids_json ? JSON.parse(row.evidence_ids_json) : row.evidence_id ? [row.evidence_id] : [];
    const attestation = row.verification_json ? JSON.parse(row.verification_json) : null;
    return [...new Set<string>([...ids, ...(attestation?.sources || []).map((source: Row) => source.evidence_id)])];
  } catch {return [];}
}
export function structuredSnapshotReadable(scope: EffectiveScope, row: Row, type: StructuredType, forReview = false): boolean {
  if (row.tenant_id !== scope.tenantId || !AuthorizationService.canRead(scope, {tenantId: scope.tenantId, securityLabel: row.security_label})) return false;
  const evidenceIds=structuredEvidenceIds(row);
  if (row.verification_json && !evidenceIds.length) return false;
  if (!evidenceIds.every(evidenceId => forReview ? evidenceReadableForReview(scope, evidenceId) : evidenceVisible(scope, evidenceId))) return false;
  return (type === 'statement' ? [row.subject_id] : [row.source_id,row.target_id]).filter(Boolean).every(entityId =>
    memoKnowledgeRead(scope.tenantId,'structured-endpoint-readable',[scope,entityId,forReview],()=>{
      const entity = prepareRead('SELECT * FROM entities WHERE tenant_id=? AND id=?').get(scope.tenantId, entityId) as Row | undefined;
      return endpointReadable(scope,entity,forReview);
    }));
}
function endpointReadable(scope:EffectiveScope,entity:Row|undefined,forReview:boolean):boolean {
  if (!forReview && entity && entityIdentityKind(entity) === 'unresolved') return false;
  if (entity?.type === 'Document') {
    const document = prepareRead('SELECT * FROM documents WHERE tenant_id=? AND id=?').get(scope.tenantId, entity.external_id) as Row | undefined;
    if (!document || !AuthorizationService.canRead(scope, {tenantId: scope.tenantId, collectionId: document.collection_id, projectId: document.project_id,
      securityLabel: document.security_label, resourceType: 'document', resourceId: document.id}, 0, forReview)) return false;
  }
  return Boolean(entity && (forReview ? AuthorizationService.canRead(scope, {tenantId: scope.tenantId, projectId: entity.project_id, securityLabel: entity.security_label})
    && (!entity.evidence_id || evidenceReadableForReview(scope, entity.evidence_id)) : entityReadableForReview(scope, entity)));
}
export function endpointsAlreadyReadable(scope:EffectiveScope,ids:string[]):boolean {
  return ids.every(id=>snapshotReadAllowed(scope.tenantId,'structured-endpoint-readable',[scope,id,false]));
}
export function prefetchRelationVisibility(scope:EffectiveScope,relations:Row[]):void {
  if(relations.length<2)return;
  const references=relations.map(row=>[row.source_id,row.target_id,row.evidence_id]);
  memoKnowledgeRead(scope.tenantId,'prefetch-relation-visibility',[scope,references],()=>{
    const ids=[...new Set<string>(references.flatMap(([source,target])=>[source,target]).filter(Boolean))],entities:Row[]=[];
    for(let offset=0;offset<ids.length;offset+=128) {
      const batch=ids.slice(offset,offset+128);
      entities.push(...prepareRead(`SELECT * FROM entities WHERE tenant_id=? AND id IN (${batch.map(()=>'?').join(',')})`).all(scope.tenantId,...batch));
    }
    prefetchEvidenceVisibility(scope,[...references.map(([, ,evidence])=>evidence),...entities.map(entity=>entity.evidence_id)].filter(Boolean));
    for(const entity of entities)memoKnowledgeRead(scope.tenantId,'structured-endpoint-readable',[scope,entity.id,false],()=>endpointReadable(scope,entity,false));
  });
}
export function structuredState(row: Row, type: StructuredType): {stale: boolean; reason: string | null} | null {
  return memoKnowledgeProof(String(row.tenant_id),'structured-state',[row,type],()=>structuredStateUncached(row,type));
}
function structuredStateUncached(row: Row, type: StructuredType): {stale: boolean; reason: string | null} | null {
  if (!row.verification_json) return null;
  if(type==='relation') {
    const candidate=prepareRead("SELECT extractor_version FROM ontology_relation_candidates WHERE tenant_id=? AND relation_id=? AND state<>'retired'").get(row.tenant_id,row.id);
    if(candidate && candidate.extractor_version!==ONTOLOGY_AUTO_RELATION_EXTRACTOR_VERSION) return {stale:true,reason:'AUTO_IDENTITY_REVIEW_REQUIRED'};
  }
  try {
    const saved = JSON.parse(row.verification_json), at = saved.as_of || nowIso();
    if (saved.imported) return {stale: true, reason: 'IMPORTED_FACT_REQUIRES_VERIFICATION'};
    if (saved.payload_revision !== digest(payload(row, type))) return {stale: true, reason: 'STRUCTURED_PAYLOAD_CHANGED'};
    const rule = getGroundingRule(row.tenant_id, saved.rule.id);
    if (!rule?.enabled || rule.revision !== saved.rule.revision) return {stale: true, reason: 'GROUNDING_RULE_CHANGED'};
    const ontology = memoKnowledgeRead(row.tenant_id,'structured-ontology-revision',rule.package_id,()=>{
      const current=getEffectiveOntology(row.tenant_id,rule.package_id||undefined);
      return {package_status:current.package_status,revision:digest(current)};
    });
    if (rule.package_id && ontology.package_status !== 'active' || ontology.revision !== saved.ontology_revision) return {stale: true, reason: 'STRUCTURED_ONTOLOGY_CHANGED'};
    const entities:Row[] = [];
    if (!Array.isArray(saved.bindings) || !saved.bindings.length || saved.bindings.some((binding: Row) => {
      const entity = prepareRead('SELECT * FROM entities WHERE tenant_id=? AND id=?').get(row.tenant_id, binding.id);
      if (entity) entities.push(entity);
      return !entity || !registeredEntityCurrent(entity)||!identityEvidenceBound(entity,(saved.sources||[]).map((source:Row)=>source.evidence_id))||entityRevision(entity) !== binding.revision;
    }) || ambiguityReason(row.tenant_id,entities)) return {stale: true, reason: 'STRUCTURED_ENTITY_CHANGED'};
    if (!Array.isArray(saved.sources) || !saved.sources.length) return {stale: true, reason: 'SOURCE_LINEAGE_MISSING'};
    for (const source of saved.sources) {
      const version = prepareRead(`SELECT v.content_hash,v.normalized_content,d.current_version,d.status,d.title FROM document_versions v JOIN documents d ON d.tenant_id=v.tenant_id AND d.id=v.document_id
        JOIN fragments f ON f.tenant_id=v.tenant_id AND f.version_id=v.id JOIN evidence e ON e.tenant_id=f.tenant_id AND e.fragment_id=f.id
        WHERE v.tenant_id=? AND v.id=? AND v.document_id=? AND e.id=?`).get(row.tenant_id, source.version_id, source.document_id, source.evidence_id) as Row | undefined;
      if (!version || version.current_version !== source.version || version.content_hash !== source.content_hash || sha256(version.normalized_content) !== source.normalized_hash
        || !['approved','published','validated'].includes(version.status)) return {stale: true, reason: 'SOURCE_CHANGED'};
      if (type === 'relation') {
        if (source.title_hash && sha256(version.title) !== source.title_hash) return {stale: true, reason: 'SOURCE_CONTEXT_CHANGED'};
        if (saved.context_policy !== RELATION_CONTEXT_POLICY && !relationContextIndependent(row.tenant_id, source.version_id,
          version.normalized_content, version.title, saved.claim, rule.template)) return {stale: true, reason: 'RELATION_CONTEXT_REVIEW_REQUIRED'};
      }
      const provenance = prepareRead('SELECT * FROM source_provenance WHERE tenant_id=? AND version_id=?').get(row.tenant_id, source.version_id) as Row | undefined;
      if (!provenance || sha256(JSON.stringify(provenance)) !== source.provenance_revision || provenance.trust_level !== 'verified') return {stale: true, reason: 'SOURCE_TRUST_CHANGED'};
      if (provenance.published_at && provenance.published_at > at || provenance.valid_from && provenance.valid_from > at || provenance.valid_to && provenance.valid_to <= at) return {stale: true, reason: 'SOURCE_TIME_CHANGED'};
    }
    return {stale: false, reason: null};
  } catch {return {stale: true, reason: 'STRUCTURED_VERIFICATION_INVALID'};}
}
export function structuredAttestation(row: Row, type: StructuredType, grounding: StructuredVerification, proof: FactVerification, changeId: string, asOf?: string): string {
  return JSON.stringify({rule_version: 'structured-fact@1.0.0', change_id: changeId, as_of: asOf || null, rule: grounding.rule,
    ontology_revision: grounding.ontology_revision, bindings: grounding.bindings, claim: grounding.rendered,
    sources: proof.sources, context_policy: proof.context_policy, verification_method: proof.method, payload_revision: digest(payload(row, type))});
}
/** Relation evidence can influence ranking even when the edge itself is not on the requested page. */
export function structuredVisibilityRevision(scope: EffectiveScope): string {
  const rows = prepareRead('SELECT * FROM relations WHERE tenant_id=? AND verification_json IS NOT NULL ORDER BY id').all(scope.tenantId) as Row[];
  return digest(rows.map(row => [row.id, !structuredState(row, 'relation')?.stale && structuredSnapshotReadable(scope, row, 'relation')]));
}

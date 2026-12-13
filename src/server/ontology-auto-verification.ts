import { AuthorizationService } from './authz.js';
import { appendAudit } from './audit.js';
import { config } from './config.js';
import { getDb, transaction } from './db.js';
import { nowIso, sha256 } from './id.js';
import { documentVisible, evidenceVisible, entityReadableForReview } from './knowledge-visibility.js';
import { getActiveLocalAccount } from './local-auth.js';
import { autoRelationRevision } from './ontology-auto-state.js';
import { ONTOLOGY_AUTO_RELATION_EXTRACTOR_VERSION, reconcileDocumentOntologyRelations } from './ontology-relations.js';
import { activeOntologyPackForCollection, getEffectiveOntology } from './ontology.js';
import { currentBindingIssue, listGroundingRules, readableBindingReasons, structuredState } from './structured-knowledge.js';
import { createTask } from './task-runtime.js';
import { semanticModelFingerprint } from './fact-verifier-settings.js';
import { invalidateSearchCache } from './search.js';
import { decryptTenantSecret, encryptTenantSecret } from './enterprise.js';
import { SourceProvenanceError } from './source-provenance.js';
import type { EffectiveScope } from '../shared/types.js';
import {entityIdentityKind} from '../shared/entity-identity.js';
import {RELATION_CONTEXT_POLICY} from './relation-context.js';

type Row = Record<string, any>;
const normalized = (value: string) => value.normalize('NFKC').replace(/\s+/gu, ' ').trim();
const curator = (roles: string[]) => roles.some(role => ['knowledge-curator','knowledge-admin','admin','platform-admin'].includes(role));

/** These contexts cannot establish an unconditional, current positive edge. The fact gate remains mandatory for everything else. */
export function automaticRelationContextReasons(sentence: string): string[] {
  const reasons: string[] = [];
  if (/[?？]/u.test(sentence)) reasons.push('RELATION_QUESTION');
  if (/\b(?:not|never|cannot|no|without|neither|false)\b|않|아니|없(?:다|는)|못\s*하|거짓|허위/iu.test(sentence)) reasons.push('RELATION_NEGATION');
  if (/\b(?:if|unless|assuming|suppose|hypothetical|may|might|could|would|should)\b|(?:다면|라면|한다면|할\s*경우|일\s*경우|가정|가능성|예시)/iu.test(sentence)) reasons.push('RELATION_CONDITIONAL');
  if (/["“”「」『』]|\b(?:says?|said|claims?|claimed|reportedly|allegedly|according to)\b|(?:주장|라고|다고|다는|인용)/iu.test(sentence)) reasons.push('RELATION_ATTRIBUTION');
  if (/\b(?:previously|formerly|once|historically|used to)\b|(?:과거|이전에는|했었다|하였다|했다|였던)/iu.test(sentence)) reasons.push('RELATION_HISTORICAL');
  return reasons;
}

function state(candidate: Row, next: string, reasons: string[], extra: {fingerprint?: string; taskId?: string; baseline?: string} = {}): void {
  const at = nowIso(), db = getDb(), changed = candidate.state !== next || candidate.reasons_json !== JSON.stringify(reasons)
    || extra.fingerprint !== undefined && extra.fingerprint !== candidate.fingerprint || extra.taskId !== undefined && extra.taskId !== candidate.task_id;
  db.prepare(`UPDATE ontology_relation_candidates SET state=?,reasons_json=?,fingerprint=COALESCE(?,fingerprint),task_id=COALESCE(?,task_id),
    baseline_revision=COALESCE(?,baseline_revision),updated_at=CASE WHEN ? THEN ? ELSE updated_at END,checked_at=? WHERE tenant_id=? AND relation_id=?`)
    .run(next,JSON.stringify(reasons),extra.fingerprint ?? null,extra.taskId ?? null,extra.baseline ?? null,Number(changed),at,at,candidate.tenant_id,candidate.relation_id);
  if (changed) appendAudit({tenantId:candidate.tenant_id,principalId:'system:ontology-candidates',action:'ontology.candidate.state',
    resourceType:'relation',resourceId:candidate.relation_id,correlationId:candidate.relation_id,details:{state:next,reasons,task_id:extra.taskId || candidate.task_id || null}});
}

function process(candidate: Row): void {
  const db = getDb(), relation = db.prepare('SELECT * FROM relations WHERE tenant_id=? AND id=?').get(candidate.tenant_id,candidate.relation_id) as Row | undefined;
  const source = db.prepare(`SELECT d.*,v.id AS version_id,v.version,v.content_hash AS version_hash,p.reviewed_by,p.trust_level,p.source_class,
    p.content_origin FROM documents d JOIN document_versions v ON v.tenant_id=d.tenant_id AND v.document_id=d.id AND v.version=d.current_version
    LEFT JOIN source_provenance p ON p.tenant_id=v.tenant_id AND p.version_id=v.id WHERE d.tenant_id=? AND d.id=?`)
    .get(candidate.tenant_id,candidate.document_id) as Row | undefined;
  if (!relation || !source || source.status === 'deleted' || source.version_id !== candidate.version_id) {
    state(candidate,'retired',['SOURCE_CHANGED']); return;
  }
  let task = candidate.task_id && db.prepare('SELECT * FROM tasks WHERE tenant_id=? AND id=?').get(candidate.tenant_id,candidate.task_id) as Row | undefined;
  // Explicit retries retain their lineage; do not manufacture a second automatic attempt.
  for (let depth = 0; task && depth < 100; depth++) {
    const retry = db.prepare('SELECT * FROM tasks WHERE tenant_id=? AND retry_of=? ORDER BY created_at DESC,id DESC LIMIT 1')
      .get(candidate.tenant_id,task.id) as Row | undefined;
    if (!retry) break;
    task = retry;
  }
  if (task && task.id !== candidate.task_id) {
    state(candidate,candidate.state,JSON.parse(candidate.reasons_json),{taskId:task.id});
    candidate.task_id = task.id;
  }
  if (task && ['queued','running'].includes(task.status)) { state(candidate,'verifying',[]); return; }
  const change = task && db.prepare('SELECT * FROM knowledge_changes WHERE tenant_id=? AND task_id=?').get(candidate.tenant_id,task.id) as Row | undefined;
  if (change?.status === 'rolled_back') { state(candidate,'held',['USER_ROLLBACK']); return; }
  if (relation.verification_json) {
    const proof = structuredState(relation,'relation');
    const revision = autoRelationRevision(relation);
    if (!proof?.stale) {
      if (!['published','approved','validated'].includes(relation.status)) {state(candidate,'held',['TARGET_CHANGED']);return;}
      state(candidate,'applied',[],change?.applied_revision === revision ? {baseline:revision} : {}); return;
    }
    // Only revalidate our own unchanged fact. Manual edits remain owned by their author.
    if (change?.applied_revision !== revision && candidate.baseline_revision !== revision) {
      state(candidate,'held',['TARGET_CHANGED']); return;
    }
    candidate.baseline_revision = revision;
    db.prepare('UPDATE ontology_relation_candidates SET baseline_revision=? WHERE tenant_id=? AND relation_id=?')
      .run(revision,candidate.tenant_id,candidate.relation_id);
  }
  if (candidate.baseline_revision !== autoRelationRevision(relation)) { state(candidate,'held',['TARGET_CHANGED']); return; }
  const evidence = db.prepare(`SELECT f.content AS quote FROM evidence e JOIN fragments f ON f.tenant_id=e.tenant_id AND f.id=e.fragment_id
    WHERE e.tenant_id=? AND e.id=?`).get(candidate.tenant_id,relation.evidence_id) as Row | undefined;
  if (!evidence) {state(candidate,'held',['EVIDENCE_UNAVAILABLE']);return;}
  const reasons = automaticRelationContextReasons(evidence.quote);
  if (reasons.length) { state(candidate,'held',reasons); return; }
  if([relation.source_id,relation.target_id].some(entityId=>entityIdentityKind(db.prepare('SELECT external_id FROM entities WHERE tenant_id=? AND id=?').get(candidate.tenant_id,entityId)||{})==='unresolved')) {
    state(candidate,'held',['ENTITY_IDENTITY_UNRESOLVED']);return;
  }
  if (source.trust_level !== 'verified' || source.content_origin !== 'human') { state(candidate,'held',['SOURCE_UNREVIEWED']); return; }
  // Automatic work uses the person who reviewed this source, with their current account and scope.
  // No synthetic administrator or recovered OIDC token is used.
  const principal = config.authMode === 'local' && source.reviewed_by && getActiveLocalAccount(candidate.tenant_id,source.reviewed_by);
  if (!principal || !curator(principal.roles)) { state(candidate,'held',['SOURCE_REVIEWER_UNAVAILABLE']); return; }
  const scope = AuthorizationService.resolveScope(principal);
  if (!documentVisible(scope,source.id) || !evidenceVisible(scope,relation.evidence_id)) { state(candidate,'held',['SOURCE_ACCESS_CHANGED']); return; }
  const packageId = activeOntologyPackForCollection(candidate.tenant_id,source.collection_id);
  const ontologyRevision = sha256(JSON.stringify(getEffectiveOntology(candidate.tenant_id,packageId)));
  if (candidate.ontology_revision !== ontologyRevision) {
    if (!relation.verification_json) {
      transaction(db => reconcileDocumentOntologyRelations({tenantId:candidate.tenant_id,documentId:source.id,db})); return;
    }
    db.prepare('UPDATE ontology_relation_candidates SET ontology_revision=? WHERE tenant_id=? AND relation_id=?')
      .run(ontologyRevision,candidate.tenant_id,candidate.relation_id);
    candidate.ontology_revision = ontologyRevision;
  }
  const subject = db.prepare('SELECT name FROM entities WHERE tenant_id=? AND id=?').get(candidate.tenant_id,relation.source_id) as Row;
  const object = db.prepare('SELECT name FROM entities WHERE tenant_id=? AND id=?').get(candidate.tenant_id,relation.target_id) as Row;
  const rules = listGroundingRules(scope).rules.filter(rule => rule.enabled && rule.target_type === 'relation' && rule.predicate === relation.type
    && (rule.package_id === (packageId || null) || !rule.package_id));
  const render = (template: string) => template.replace('{subject}', () => subject.name).replace('{object}', () => object.name);
  // A package-specific reviewed grammar takes precedence; exact source wording wins within it.
  rules.sort((a,b) => Number(b.package_id === packageId) - Number(a.package_id === packageId)
    || Number(normalized(render(b.template)) === normalized(candidate.sentence)) - Number(normalized(render(a.template)) === normalized(candidate.sentence)) || a.id.localeCompare(b.id));
  const rule = rules[0];
  if (!rule) { state(candidate,'held',['GROUNDING_RULE_UNAVAILABLE']); return; }
  const verifierFingerprint = semanticModelFingerprint(scope);
  const provenance = db.prepare('SELECT * FROM source_provenance WHERE tenant_id=? AND version_id=?').get(candidate.tenant_id,candidate.version_id);
  const fingerprint = sha256(JSON.stringify([RELATION_CONTEXT_POLICY,source.title,candidate.version_id,candidate.sentence,candidate.ontology_revision,rule,provenance,
    autoRelationRevision(relation),[relation.source_id,relation.target_id].map(entityId => db.prepare('SELECT * FROM entities WHERE tenant_id=? AND id=?').get(candidate.tenant_id,entityId)),
    scope.aclFingerprint,verifierFingerprint]));
  let retry = '';
  if (task && fingerprint === candidate.fingerprint) {
    const output = task.result_json ? JSON.parse(task.result_json) : {};
    const checks = change ? JSON.parse(change.verification_json) : {};
    const codes = checks.claims?.flatMap((claim: Row) => claim.reasons || []) || [];
    const terminal = task.status === 'cancelled' ? ['TASK_CANCELLED'] : task.status === 'failed' ? [output.code || 'TASK_FAILED'] : [];
    const reasons = [...new Set<string>([...(checks.hold_reasons || []),...(checks.grounding?.reasons || []),...codes,...terminal])];
    // A third entity can change without either endpoint changing. Retry only a
    // resolved binding hold and keep the request idempotent for this prior task.
    if (change?.status === 'held' && !terminal.length && reasons.length === 1
      && ['STRUCTURED_ENTITY_AMBIGUOUS','STRUCTURED_ENTITY_UNAVAILABLE'].includes(reasons[0])
      && !currentBindingIssue(scope,[relation.source_id,relation.target_id])) retry = ':' + task.id;
    else { state(candidate,'held',reasons.length ? reasons : ['VERIFICATION_HELD']); return; }
  }
  const key = `auto-relation:${sha256(`${candidate.relation_id}:${fingerprint}${retry}`)}`;
  const args = {target_type:'relation',target_id:relation.id,base_revision:autoRelationRevision(relation),request_key:key,
    relation:{source_id:relation.source_id,type:relation.type,target_id:relation.target_id},grounding_rule_id:rule.id,grounding_rule_revision:rule.revision,
    claims:[{id:'relation',text:render(rule.template),evidence:[{evidence_id:relation.evidence_id,document_version:source.version,content_hash:source.version_hash,quote:evidence.quote}]}]};
  transaction(() => {
    const queued = createTask(principal,scope,{tool:'knowledge.propose_change',args,sessionId:null,requestKey:key,replayPolicy:'verified'});
    state(candidate,'verifying',[],{fingerprint,taskId:queued.task_id});
  });
}

/** Bounded durable discovery. Tasks own asynchronous model calls and cooperative commit checks. */
export function recoverAutomaticRelationVerifications(limit = 20): void {
  const db = getDb();
  const legacy = db.prepare(`SELECT DISTINCT r.tenant_id,e.document_id FROM relations r JOIN evidence e ON e.tenant_id=r.tenant_id AND e.id=r.evidence_id
    JOIN documents d ON d.tenant_id=e.tenant_id AND d.id=e.document_id WHERE d.status<>'deleted'
    AND (r.extractor_version LIKE 'ontology-auto@%' AND r.extractor_version<>? OR EXISTS(
      SELECT 1 FROM ontology_relation_candidates c WHERE c.tenant_id=r.tenant_id AND c.relation_id=r.id AND c.state<>'retired' AND c.extractor_version<>?))
    AND r.status<>'deprecated'
    AND NOT EXISTS(SELECT 1 FROM ontology_relation_migration_errors m WHERE m.tenant_id=r.tenant_id AND m.document_id=e.document_id AND m.retry_at>?)
    ORDER BY r.tenant_id,e.document_id LIMIT 5`).all(ONTOLOGY_AUTO_RELATION_EXTRACTOR_VERSION,ONTOLOGY_AUTO_RELATION_EXTRACTOR_VERSION,nowIso()) as Row[];
  for (const row of legacy) {
    try {
      transaction(db => {
        reconcileDocumentOntologyRelations({tenantId:row.tenant_id,documentId:row.document_id,db});
        db.prepare('DELETE FROM ontology_relation_migration_errors WHERE tenant_id=? AND document_id=?').run(row.tenant_id,row.document_id);
      });
    } catch (error) {
      const code = (error as {code?:string}).code || 'AUTO_MIGRATION_UNAVAILABLE';
      db.prepare(`INSERT INTO ontology_relation_migration_errors(tenant_id,document_id,code,retry_at) VALUES(?,?,?,?)
        ON CONFLICT(tenant_id,document_id) DO UPDATE SET code=excluded.code,retry_at=excluded.retry_at`)
        .run(row.tenant_id,row.document_id,code,new Date(Date.now()+300000).toISOString());
      appendAudit({tenantId:row.tenant_id,principalId:'system:ontology-candidates',action:'ontology.candidate.migration_failed',
        resourceType:'document',resourceId:row.document_id,correlationId:row.document_id,details:{code}});
    }
  }
  const candidates = db.prepare("SELECT * FROM ontology_relation_candidates WHERE state<>'retired' ORDER BY COALESCE(checked_at,''),relation_id LIMIT ?")
    .all(Math.max(1,Math.min(100,limit))) as Row[];
  for (const candidate of candidates) {
    try { process(candidate); }
    catch (error) { state(candidate,'held',[(error as {code?:string}).code || 'AUTO_VERIFICATION_UNAVAILABLE']); }
  }
  if (legacy.length) invalidateSearchCache();
}

export function listAutomaticRelationCandidates(scope: EffectiveScope, options: {limit?: number; cursor?: string} = {}) {
  const limit = options.limit ?? 20;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new SourceProvenanceError('INVALID_ARGUMENT','관계 후보 조회 개수를 확인하세요.');
  const fingerprint = sha256(JSON.stringify([scope.tenantId,scope.principalId,scope.aclFingerprint]));
  let cursor: Row | undefined;
  if (options.cursor) {
    try {
      if (options.cursor.length > 2048) throw new Error();
      cursor = JSON.parse(decryptTenantSecret(scope.tenantId,options.cursor)!);
      if (!cursor || cursor.purpose !== 'auto-relation-cursor' || cursor.fingerprint !== fingerprint || typeof cursor.at !== 'string' || typeof cursor.id !== 'string') throw new Error();
    } catch { throw new SourceProvenanceError('CURSOR_INVALID','관계 후보 조회 범위가 바뀌었습니다. 처음부터 조회하세요.'); }
  }
  const db = getDb(), rows = db.prepare(`SELECT c.*,r.source_id,r.target_id,r.type,r.evidence_id,r.security_label,d.title AS document_title FROM ontology_relation_candidates c
    JOIN relations r ON r.tenant_id=c.tenant_id AND r.id=c.relation_id JOIN documents d ON d.tenant_id=c.tenant_id AND d.id=c.document_id
    WHERE c.tenant_id=? ${cursor ? 'AND (c.created_at<? OR (c.created_at=? AND c.relation_id<?))' : ''}
    ORDER BY c.created_at DESC,c.relation_id DESC LIMIT 501`)
    .all(scope.tenantId,...(cursor ? [cursor.at,cursor.at,cursor.id] : [])) as Row[];
  const items: Row[] = [];
  let scanned = 0, last: Row | undefined;
  for (const row of rows.slice(0,500)) {
    last = row; scanned++;
    if (documentVisible(scope,row.document_id) && evidenceVisible(scope,row.evidence_id)
      && AuthorizationService.canRead(scope,{tenantId:scope.tenantId,securityLabel:row.security_label})
      && [row.source_id,row.target_id].every(entityId => {
        const entity = db.prepare('SELECT * FROM entities WHERE tenant_id=? AND id=?').get(scope.tenantId,entityId);
        return entity && entityReadableForReview(scope,entity);
      })) {
      const relation = db.prepare('SELECT * FROM relations WHERE tenant_id=? AND id=?').get(scope.tenantId,row.relation_id)!;
      const proof = structuredState(relation,'relation');
      items.push({relation_id:row.relation_id,document_id:row.document_id,document_title:row.document_title,version_id:row.version_id,type:row.type,
        sentence:row.sentence,state:proof?.stale ? 'held' : row.state,reasons:proof?.stale ? [proof.reason] : readableBindingReasons(scope,[row.source_id,row.target_id],JSON.parse(row.reasons_json)),
        task_id:row.task_id,updated_at:row.updated_at,checked_at:row.checked_at});
    }
    if (items.length === limit) break;
  }
  return {items,cursor:rows.length>scanned && last ? encryptTenantSecret(scope.tenantId,
    JSON.stringify({purpose:'auto-relation-cursor',fingerprint,at:last.created_at,id:last.relation_id})).ciphertext : null};
}

import {afterEach, expect, it} from 'vitest';
import request from 'supertest';
import {createApp} from './app.js';
import {getDb, transaction} from './db.js';
import {config} from './config.js';
import {id, nowIso, sha256} from './id.js';
import {AuthorizationService} from './authz.js';
import {ingestDocument} from './ingest.js';
import {getSourceProvenance, reviewSourceProvenance} from './source-provenance.js';
import {submitKnowledgeChange} from './knowledge-changes.js';
import {parseProposedClaims} from './fact-verifier.js';
import {documentVisible, evidenceReadableForReview, materializedPageVisible} from './knowledge-visibility.js';
import {searchKnowledge} from './search.js';
import {exportKnowledgePackage, importKnowledgePackage, previewKnowledgePackageImport, verifyKnowledgePackage, finalizePackageImportApproval} from './packages.js';
import {listPackageAccess, remapPackageAccess} from './package-access.js';
import {canonicalJson} from './supplychain.js';
import {signTenantArtifact} from './crypto.js';
import {configuredTenantKeyResolver} from './enterprise.js';
import {verifyAuditChain} from './audit.js';
import type {Principal} from '../shared/types.js';
import type {ApprovalRecord} from './approvals.js';

type Row = Record<string, any>;
const authMode = config.authMode;
afterEach(() => {config.authMode = authMode;});
function principal(): Principal {
  const tenantId = id('acl_tenant');
  getDb().prepare('INSERT INTO tenants(id,name,created_at,updated_at) VALUES (?,?,?,?)').run(tenantId, tenantId, nowIso(), nowIso());
  return {tenantId, principalId: id('acl_owner'), roles: ['employee','admin','knowledge-admin'], collectionIds: ['*'], projectIds: ['*'], clearance: 'restricted', displayName: '이관 관리자', locale: 'ko-KR'};
}
function headers(actor: Principal) {return {'x-tenant-id': actor.tenantId, 'x-principal-id': actor.principalId, 'x-roles': actor.roles.join(','),
  'x-collections': actor.collectionIds.join(','), 'x-projects': actor.projectIds.join(','), 'x-clearance': actor.clearance, 'idempotency-key': id('request')};}
function review(actor: Principal, documentId: string) {
  const scope = AuthorizationService.resolveScope(actor);
  reviewSourceProvenance(actor, scope, documentId, {revision: getSourceProvenance(scope, documentId)!.revision,
    reason: '이 환경에서 원문과 발행 주체를 직접 확인함', trust_level: 'verified', source_class: 'primary'});
}
async function fixture() {
  const actor = principal(), otherId = id('source_member'), collectionId = id('acl_collection');
  const source = await ingestDocument({tenantId: actor.tenantId, principalId: actor.principalId, title: '권한을 유지하는 자료 이관',
    filename: 'access.md', mimeType: 'text/markdown', buffer: Buffer.from(`문서 보존 기간은 7일이다.\n\n발행 기관은 자료 관리팀이다.\n\n자료 번호: ${actor.tenantId}`),
    collectionId, securityLabel: 'internal', provenance: {actorKind: 'human', contentOrigin: 'human'}});
  review(actor, source.documentId);
  const evidence = getDb().prepare('SELECT e.id,f.content FROM evidence e JOIN fragments f ON f.id=e.fragment_id WHERE e.document_id=?').get(source.documentId)!;
  const claims = parseProposedClaims([{id: 'retention', text: '문서 보존 기간은 7일이다.', evidence: [{evidence_id: evidence.id,
    document_version: 1, content_hash: source.contentHash, quote: evidence.content}]}]);
  const derived = await submitKnowledgeChange(actor, AuthorizationService.resolveScope(actor), {target_type: 'source', collection_id: collectionId, claims, request_key: id('derived')});
  expect(derived.status).toBe('applied');
  const connectorId = id('connector'), at = nowIso();
  getDb().prepare(`INSERT INTO connectors(id,tenant_id,connector_type,config_json,credential_ref,created_by,created_at,updated_at)
    VALUES (?,?,'filesystem',?,? ,?,?,?)`).run(connectorId, actor.tenantId, JSON.stringify({rootPath: '/private/source', marker: 'private-config-must-stay'}), 'secret-reference-must-stay', actor.principalId, at, at);
  getDb().prepare('INSERT INTO connector_items(tenant_id,connector_id,source_item_id,document_id,permission_managed,created_at,updated_at) VALUES (?,?,?,?,1,?,?)')
    .run(actor.tenantId, connectorId, 'access.md', source.documentId, at, at);
  for (const [account, who] of [['source-owner', actor.principalId],['source-member', otherId]]) {
    getDb().prepare(`INSERT INTO resource_acl(tenant_id,resource_type,resource_id,principal_id,source_account,connector_id,permission,created_at,updated_at)
      VALUES (?,'document',?,?,?,?,'read',?,?)`).run(actor.tenantId, source.documentId, who, account, connectorId, at, at);
  }
  const exportWith = (who = actor) => exportKnowledgePackage({tenantId: actor.tenantId, principalId: who.principalId, accessScope: AuthorizationService.resolveScope(who), correlationId: id('export')}).package as Row;
  const bundle = exportWith();
  return {actor, otherId, collectionId, source, evidence, claims, derived, connectorId, bundle, exportWith};
}
function removeSource(actor: Principal) {
  transaction(db => {
    for (const table of ['source_imports','source_reviews','source_provenance','verified_source_links','verified_source_versions','deleted_evidence_access',
      'knowledge_changes','materialized_pages','page_revisions','relations','entity_aliases','entities','statements','evidence','fragments','document_versions','documents','collection_policies','collections']) {
      db.prepare(`DELETE FROM ${table} WHERE tenant_id=?`).run(actor.tenantId);
    }
  });
}
function mapping(f: Awaited<ReturnType<typeof fixture>>, target: Principal, denied = false) {
  return [{source_principal_id: f.actor.principalId, destination_principal_id: denied ? null : target.principalId},
    {source_principal_id: f.otherId, destination_principal_id: null}];
}
function importTo(f: Awaited<ReturnType<typeof fixture>>, target: Principal, identityMappings: unknown = mapping(f, target), mergeStrategy = 'skip') {
  return importKnowledgePackage({tenantId: target.tenantId, principal: target, correlationId: id('import'), package: f.bundle, identityMappings, mergeStrategy});
}
function resign(bundle: Row) {
  for (const section of bundle.manifest.sections) {const bytes = canonicalJson(bundle.sections[section.name]); section.sha256 = sha256(bytes); section.bytes = Buffer.byteLength(bytes);}
  const manifest = bundle.manifest; manifest.signature.hmac = '0'.repeat(64);
  manifest.signature.hmac = signTenantArtifact(canonicalJson(manifest), configuredTenantKeyResolver(manifest.signature.key_reference, manifest.signature.key_version)!,
    {tenantId: manifest.source_tenant_id, purpose: 'knowledge-package-manifest-v1', keyReference: manifest.signature.key_reference, keyVersion: manifest.signature.key_version});
}

it('exports an authorized signed snapshot, previews explicit mappings, and imports atomically without a live connector or inherited trust', async () => {
  const f = await fixture(), target = principal(), serialized = JSON.stringify(f.bundle);
  expect(verifyKnowledgePackage(f.bundle).valid).toBe(true);
  expect(serialized).not.toContain('private-config-must-stay'); expect(serialized).not.toContain('secret-reference-must-stay');
  expect(f.bundle.sections.knowledge.provenance.source_access).toEqual(expect.arrayContaining([expect.objectContaining({document_id: f.source.documentId, restricted: true,
    principals: expect.arrayContaining([f.actor.principalId, f.otherId])})]));
  expect(() => f.exportWith({...f.actor, principalId: id('non_reader')})).toThrow(expect.objectContaining({code: 'PACKAGE_EXPORT_SCOPE_DENIED'}));
  expect(() => exportKnowledgePackage({tenantId: f.actor.tenantId, principalId: f.actor.principalId, correlationId: id('scope')}))
    .toThrow(expect.objectContaining({code: 'PACKAGE_EXPORT_SCOPE_REQUIRED'}));
  removeSource(f.actor);
  const app = createApp();
  const preview = await request(app).post('/api/v1/packages/import/preview').set(headers(target)).send({package: f.bundle}).expect(200);
  expect(preview.body).toMatchObject({ready: false, restricted_documents: 1, required_identities: expect.arrayContaining([{source_principal_id: f.actor.principalId, document_ids: [f.source.documentId]}])});
  await request(app).post('/api/v1/packages/import').set(headers(target)).send({package: f.bundle, merge_strategy: 'skip'}).expect(409);
  expect(getDb().prepare('SELECT count(*) AS n FROM documents WHERE tenant_id=?').get(target.tenantId)!.n).toBe(0);
  const key = headers(target), payload = {package: f.bundle, merge_strategy: 'skip', identity_mappings: mapping(f, target)};
  const imported = await request(app).post('/api/v1/packages/import').set(key).send(payload).expect(201);
  expect(imported.body.counts.source_access).toEqual({created: 1, replaced: 0, retained: 0});
  const replay = await request(app).post('/api/v1/packages/import').set(key).send(payload).expect(201);
  expect(replay.headers['idempotency-replayed']).toBe('true');
  expect(getDb().prepare('SELECT count(*) AS n FROM connectors WHERE tenant_id=?').get(target.tenantId)!.n).toBe(0);
  const scope = AuthorizationService.resolveScope(target);
  expect(documentVisible(scope, f.source.documentId)).toBe(true);
  expect(getSourceProvenance(scope, f.source.documentId)!.trust_level).toBe('unreviewed');
  expect(documentVisible(scope, String(f.derived.target_id))).toBe(false);
  for (const who of [f.actor.principalId, f.otherId, id('unmapped_reader')]) expect(documentVisible(AuthorizationService.resolveScope({...target, principalId: who}), f.source.documentId)).toBe(false);
  const delegated = {...target, principalId: 'agent:reader', agent: {connectionId: id('connection'), ownerId: target.principalId, scopes: ['knowledge:read'], credentialId: id('credential')}};
  expect(documentVisible(AuthorizationService.resolveScope(delegated), f.source.documentId)).toBe(true);
  expect(() => previewKnowledgePackageImport({tenantId: target.tenantId, principal: delegated, package: f.bundle})).toThrow(expect.objectContaining({code: 'ADMIN_REQUIRED'}));
});

it('revokes cached reads, historical evidence, published derivatives, and Agent owner access without relaxing a live connector restriction', async () => {
  const f = await fixture(), target = principal(); removeSource(f.actor); importTo(f, target); review(target, f.source.documentId);
  const scope = AuthorizationService.resolveScope(target);
  const page = await submitKnowledgeChange(target, scope, {target_type: 'wiki', claims: f.claims, request_key: id('wiki')}); expect(page.status).toBe('applied');
  const pageRow = getDb().prepare('SELECT * FROM materialized_pages WHERE id=?').get(String(page.target_id))!;
  expect(searchKnowledge('문서 보존 기간', scope).results.some(row => row.documentId === f.source.documentId)).toBe(true);
  expect(materializedPageVisible(scope, pageRow)).toBe(true);
  const saved = listPackageAccess(target)[0];
  remapPackageAccess(target, f.source.documentId, {revision: saved.revision, identity_mappings: mapping(f, target, true)}, id('revoke'));
  expect(documentVisible(scope, f.source.documentId)).toBe(false);
  expect(evidenceReadableForReview(scope, String(f.evidence.id))).toBe(false);
  expect(materializedPageVisible(scope, pageRow)).toBe(false);
  expect(searchKnowledge('문서 보존 기간', scope).results.some(row => row.documentId === f.source.documentId || row.id === page.target_id)).toBe(false);
  const app = createApp();
  await request(app).get(`/api/v1/documents/${f.source.documentId}/versions/1`).set(headers(target)).expect(404);
  const list = await request(app).get('/api/v1/documents').set(headers(target)).expect(200);
  expect(list.body.documents.some((row: Row) => row.id === f.source.documentId)).toBe(false);
  const agentScope = AuthorizationService.resolveScope({...target, principalId: 'agent:reader', agent: {connectionId: id('con'), ownerId: target.principalId, scopes: ['knowledge:read'], credentialId: id('cred')}});
  expect(documentVisible(agentScope, f.source.documentId)).toBe(false);
  expect(importTo(f, target).counts).toMatchObject({source_access: {created: 0, retained: 1}});
  expect(documentVisible(scope, f.source.documentId)).toBe(false); // Reimport cannot restore a revoked grant.
  expect(() => remapPackageAccess(target, f.source.documentId, {revision: saved.revision, identity_mappings: mapping(f, target)}, id('stale')))
    .toThrow(expect.objectContaining({code: 'PACKAGE_SOURCE_ACL_REVISION_CONFLICT'}));
  remapPackageAccess(target, f.source.documentId, {revision: saved.revision + 1, identity_mappings: mapping(f, target)}, id('restore'));
  expect(documentVisible(scope, f.source.documentId)).toBe(true);
  getDb().prepare('INSERT INTO connector_items(tenant_id,connector_id,source_item_id,document_id,permission_managed,created_at,updated_at) VALUES (?,?,?,?,1,?,?)')
    .run(target.tenantId, id('additional_connector'), 'test', f.source.documentId, nowIso(), nowIso());
  expect(documentVisible(scope, f.source.documentId)).toBe(false); // The snapshot does not override live source ACLs.
});

it('keeps explicit denial closed, rejects stripped or downgraded snapshots, and still accepts old unprotected packages', async () => {
  const f = await fixture(), target = principal();
  for (const change of [(value: Row) => {value.sections.knowledge.provenance.source_access.pop(); value.manifest.sections.find((row: Row) => row.name === 'knowledge').records--;},
    (value: Row) => {value.manifest.schema_version = '1.2.0'; value.manifest.package_version = '1.2.0';},
    (value: Row) => {value.sections.knowledge.provenance.source_access[0].principals.push('*'); value.sections.knowledge.provenance.source_access[0].restricted = false;}]) {
    const malformed = structuredClone(f.bundle); change(malformed); resign(malformed);
    expect(verifyKnowledgePackage(malformed)).toMatchObject({valid: false, code: 'PACKAGE_SOURCE_ACL_INVALID'});
  }
  const old = structuredClone(f.bundle); old.manifest.sections.find((row: Row) => row.name === 'knowledge').records -= old.sections.knowledge.provenance.source_access.length;
  delete old.sections.knowledge.provenance.source_access;
  old.manifest.schema_version = '1.2.0'; old.manifest.package_version = '1.2.0'; resign(old);
  expect(verifyKnowledgePackage(old).valid).toBe(true);
  removeSource(f.actor); importTo(f, target, mapping(f, target, true));
  expect(listPackageAccess(target)[0].destination_principals).toEqual([]);
  importKnowledgePackage({tenantId: target.tenantId, principal: target, correlationId: id('legacy'), package: old, mergeStrategy: 'skip'});
  expect(documentVisible(AuthorizationService.resolveScope(target), f.source.documentId)).toBe(false);
  expect(() => importTo(f, target, [...mapping(f, target), {source_principal_id: '*', destination_principal_id: target.principalId}]))
    .toThrow(expect.objectContaining({code: 'PACKAGE_IDENTITY_MAPPING_INVALID'}));
});

it('rejects existing document identity collisions and rolls all imported rows back when access storage fails', async () => {
  const f = await fixture(), target = principal();
  expect(() => importTo(f, target)).toThrow(expect.objectContaining({code: 'PACKAGE_SOURCE_ACL_CONFLICT'}));
  removeSource(f.actor);
  const trigger = id('access_failure');
  getDb().exec(`CREATE TRIGGER ${trigger} BEFORE INSERT ON package_document_access WHEN NEW.tenant_id='${target.tenantId}' BEGIN SELECT RAISE(ABORT,'access-storage-failure'); END`);
  try {
    expect(() => importTo(f, target)).toThrow('access-storage-failure');
    for (const table of ['documents','document_versions','source_imports','source_provenance','package_document_access','knowledge_package_migrations']) {
      expect(getDb().prepare(`SELECT count(*) AS n FROM ${table} WHERE tenant_id=?`).get(target.tenantId)!.n).toBe(0);
    }
  } finally {getDb().exec(`DROP TRIGGER ${trigger}`);}
});

it('binds approved overwrite to its mapping and current destination access, then applies an unchanged approved snapshot', async () => {
  const f = await fixture(), target = principal(); removeSource(f.actor); importTo(f, target);
  const pending = importTo(f, target, mapping(f, target, true), 'overwrite');
  const approval = {...pending.approval as ApprovalRecord, status: 'approved' as const};
  const tampered = structuredClone(approval); tampered.action.identity_mappings = mapping(f, target);
  expect(() => finalizePackageImportApproval({tenantId: target.tenantId, principalId: id('approver'), correlationId: id('approve'), approval: tampered}))
    .toThrow(expect.objectContaining({code: 'KNOWLEDGE_PACKAGE_APPROVAL_BINDING_MISMATCH'}));
  remapPackageAccess(target, f.source.documentId, {revision: 1, identity_mappings: mapping(f, target, true)}, id('revoke'));
  const stale = await request(createApp()).post(`/api/v1/approvals/${pending.approval_id}/decision`)
    .set(headers({...target, principalId: id('reviewer')})).send({decision: 'approved', reason: '미리보기 이후 권한 변경 확인'}).expect(409);
  expect(stale.body.code).toBe('KNOWLEDGE_PACKAGE_APPROVAL_BINDING_MISMATCH');
  const fresh = importTo(f, target, mapping(f, target), 'overwrite');
  await request(createApp()).post(`/api/v1/approvals/${fresh.approval_id}/decision`)
    .set(headers({...target, principalId: id('reviewer')})).send({decision: 'approved', reason: '현재 권한과 계정 대응 확인'}).expect(200);
  expect(documentVisible(AuthorizationService.resolveScope(target), f.source.documentId)).toBe(true);
  const history = JSON.parse(String(getDb().prepare("SELECT details_json FROM audit_log WHERE tenant_id=? AND action='package.access.import' ORDER BY rowid DESC LIMIT 1").get(target.tenantId)!.details_json));
  expect(history.before).toMatchObject({revision: 2, source_access: expect.objectContaining({restricted: true}), identity_mappings: expect.arrayContaining([{source_principal_id: f.actor.principalId, destination_principal_id: null}])});
  expect(history.identity_mappings).toEqual(expect.arrayContaining([{source_principal_id: f.actor.principalId, destination_principal_id: target.principalId}]));
  expect(verifyAuditChain(target.tenantId).valid).toBe(true);
});

it('reexports the effective restriction with new local identities for a second independent transfer', async () => {
  const f = await fixture(), target = principal(); removeSource(f.actor); importTo(f, target);
  const second = exportKnowledgePackage({tenantId: target.tenantId, principalId: target.principalId, accessScope: AuthorizationService.resolveScope(target), correlationId: id('second')}).package as Row;
  expect(second.sections.knowledge.provenance.source_access.find((row: Row) => row.document_id === f.source.documentId))
    .toMatchObject({restricted: true, principals: [target.principalId], origins: [expect.objectContaining({kind: 'package', source_tenant_id: f.actor.tenantId})]});
  expect(verifyKnowledgePackage(second).valid).toBe(true);
  removeSource(target); const third = principal();
  importKnowledgePackage({tenantId: third.tenantId, principal: third, correlationId: id('third'), package: second, mergeStrategy: 'skip',
    identityMappings: [{source_principal_id: target.principalId, destination_principal_id: third.principalId}]});
  expect(documentVisible(AuthorizationService.resolveScope(third), f.source.documentId)).toBe(true);
  expect(documentVisible(AuthorizationService.resolveScope({...third, principalId: target.principalId}), f.source.documentId)).toBe(false);
});

it('requires active tenant-local destination accounts and closes imported grants when the authentication realm changes', async () => {
  const f = await fixture(), target = principal(); removeSource(f.actor); config.authMode = 'local';
  expect(() => importTo(f, target)).toThrow(expect.objectContaining({code: 'PACKAGE_DESTINATION_IDENTITY_INVALID'}));
  getDb().prepare(`INSERT INTO local_users(id,tenant_id,username,email,display_name,password_hash,status,created_at,updated_at) VALUES (?,?,?,?,?,?,'active',?,?)`)
    .run(target.principalId, target.tenantId, target.principalId, `${target.principalId}@example.test`, '이관 계정', 'unused-test-password-hash', nowIso(), nowIso());
  importTo(f, target);
  const scope = AuthorizationService.resolveScope(target); expect(documentVisible(scope, f.source.documentId)).toBe(true);
  const pending = importTo(f, target, mapping(f, target), 'overwrite');
  getDb().prepare("UPDATE local_users SET status='disabled' WHERE id=?").run(target.principalId);
  expect(() => finalizePackageImportApproval({tenantId: target.tenantId, principalId: id('reviewer'), correlationId: id('approve'),
    approval: {...pending.approval as ApprovalRecord, status: 'approved'}})).toThrow(expect.objectContaining({code: 'PACKAGE_DESTINATION_IDENTITY_INVALID'}));
  config.authMode = 'demo';
  expect(documentVisible(scope, f.source.documentId)).toBe(false);
  expect(searchKnowledge('문서 보존 기간', scope).results.some(row => row.documentId === f.source.documentId)).toBe(false);
  expect(listPackageAccess(target)[0].identity_realm_matches).toBe(false);
  remapPackageAccess(target, f.source.documentId, {revision: 1, identity_mappings: mapping(f, target)}, id('realm'));
  expect(documentVisible(scope, f.source.documentId)).toBe(true);
});

it('protects access management with human administration, revisions, audit, and HTTP idempotence', async () => {
  const f = await fixture(), target = principal(); removeSource(f.actor); importTo(f, target);
  const app = createApp();
  await request(app).get('/api/v1/packages/access').set(headers({...target, roles: ['employee']})).expect(403);
  const listed = await request(app).get('/api/v1/packages/access').set(headers(target)).expect(200);
  expect(listed.body.documents).toHaveLength(1);
  const key = headers(target), payload = {revision: 1, identity_mappings: mapping(f, target, true)};
  await request(app).patch(`/api/v1/packages/access/${f.source.documentId}`).set(key).send(payload).expect(200);
  const replay = await request(app).patch(`/api/v1/packages/access/${f.source.documentId}`).set(key).send(payload).expect(200);
  expect(replay.headers['idempotency-replayed']).toBe('true');
  expect(listPackageAccess(target)[0].revision).toBe(2);
  expect(getDb().prepare("SELECT count(*) AS n FROM audit_log WHERE tenant_id=? AND action='package.access.remap'").get(target.tenantId)!.n).toBe(1);
});

it('rechecks current permissions before replaying a cached package export response', async () => {
  const f = await fixture(), app = createApp(), key = headers(f.actor), path = '/api/v1/packages/export';
  const exported = await request(app).post(path).set(key).send({scope_type: 'tenant'}).expect(201);
  expect(exported.body.package.sections.knowledge.provenance.source_access).toHaveLength(2);
  getDb().prepare("DELETE FROM resource_acl WHERE tenant_id=? AND principal_id=?").run(f.actor.tenantId, f.actor.principalId);
  const replay = await request(app).post(path).set(key).send({scope_type: 'tenant'}).expect(403);
  expect(replay.body.code).toBe('PACKAGE_EXPORT_SCOPE_DENIED');
  expect(replay.body.package).toBeUndefined();
});

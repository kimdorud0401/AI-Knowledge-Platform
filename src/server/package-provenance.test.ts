import {expect, it} from 'vitest';
import request from 'supertest';
import {createApp} from './app.js';
import {AuthorizationService} from './authz.js';
import {getDb, transaction} from './db.js';
import {id, nowIso, sha256} from './id.js';
import {ingestDocument, deleteDocumentCascade} from './ingest.js';
import {getSourceProvenance, reviewSourceProvenance} from './source-provenance.js';
import {submitKnowledgeChange, getKnowledgeChangeTarget} from './knowledge-changes.js';
import {documentVisible, evidenceReadableForReview} from './knowledge-visibility.js';
import {parseProposedClaims, verifyProposedClaims} from './fact-verifier.js';
import {exportKnowledgePackage, importKnowledgePackage, verifyKnowledgePackage} from './packages.js';
import {provenanceTransferTables} from './package-provenance.js';
import {canonicalJson} from './supplychain.js';
import {signTenantArtifact} from './crypto.js';
import {configuredTenantKeyResolver} from './enterprise.js';
import {searchKnowledge} from './search.js';
import type {Principal} from '../shared/types.js';

type Row = Record<string, any>;
function tenant(): string {
  const value = id('transfer_tenant');
  getDb().prepare('INSERT INTO tenants(id,name,created_at,updated_at) VALUES (?,?,?,?)').run(value, value, nowIso(), nowIso());
  return value;
}
async function fixture() {
  const tenantId = tenant(), sourceCollection = id('proof_collection'), destination = id('derived_collection');
  const principal: Principal = {tenantId, principalId: id('reviewer'), displayName: '출처 검토자', roles: ['employee', 'knowledge-admin'],
    collectionIds: [sourceCollection, destination], projectIds: [], clearance: 'confidential', locale: 'ko-KR'};
  const scope = AuthorizationService.resolveScope(principal), title = `이관 지침 ${tenantId}`;
  getDb().prepare("INSERT INTO collections(id,tenant_id,name,description,updated_at) VALUES (?,?,?,'test',?)").run(destination, tenantId, destination, nowIso());
  const source = await ingestDocument({tenantId, principalId: principal.principalId, actingPrincipal: principal, accessScope: scope,
    collectionId: sourceCollection, title, filename: 'source.md', mimeType: 'text/markdown', securityLabel: 'internal',
    buffer: Buffer.from(`# ${title}\n\n문서 보존 기간은 7일이다.\n\n발행 기관은 자료 관리팀이다.`), provenance: {actorKind: 'human', contentOrigin: 'human'}});
  reviewSourceProvenance(principal, scope, source.documentId, {revision: getSourceProvenance(scope, source.documentId)!.revision,
    reason: '발행 원문을 직접 확인한 이전 환경의 검토입니다.', trust_level: 'verified', source_class: 'primary'});
  const proof = getDb().prepare('SELECT e.id,f.content FROM evidence e JOIN fragments f ON f.id=e.fragment_id WHERE e.document_id=?').get(source.documentId)!;
  const claims = parseProposedClaims([{id: 'retention', text: '문서 보존 기간은 7일이다.', evidence: [{evidence_id: proof.id,
    document_version: 1, content_hash: source.contentHash, quote: proof.content}]}]);
  const derived = await submitKnowledgeChange(principal, scope, {target_type: 'source', collection_id: destination, claims, request_key: id('proposal')});
  expect(derived.status, JSON.stringify(derived.verification)).toBe('applied');
  const page = await submitKnowledgeChange(principal, scope, {target_type: 'wiki', claims, request_key: id('proposal')});
  expect(page.status, JSON.stringify(page.verification)).toBe('applied');
  const exportPackage = (collectionId?: string) => exportKnowledgePackage({tenantId, principalId: principal.principalId, correlationId: id('test'),
    ...(collectionId ? {scopeType: 'collection', collectionId} : {scopeType: 'tenant'})}).package as Row;
  return {tenantId, principal, scope, sourceCollection, destination, source, derived, page, claims, exportPackage};
}
// Each fixture owns a unique tenant in Vitest's temporary database. Removing only its rows frees
// globally unique IDs to simulate a separate destination without changing any user database.
function removeSourceCopy(tenantId: string) {
  transaction(db => {
    for (const table of ['source_imports','source_reviews','source_provenance','verified_source_links','verified_source_versions','deleted_evidence_access',
      'knowledge_changes','materialized_pages','page_revisions','relations','entity_aliases','entities','statements','evidence','fragments','document_versions',
      'documents','collection_policies','collections']) db.prepare(`DELETE FROM ${table} WHERE tenant_id=?`).run(tenantId);
  });
}
function destination(f: Awaited<ReturnType<typeof fixture>>) {
  const principal = {...f.principal, tenantId: tenant(), principalId: id('importer')}, scope = AuthorizationService.resolveScope(principal);
  return {principal, scope, importPackage: (document: Row) => importKnowledgePackage({tenantId: principal.tenantId, principal,
    correlationId: id('import'), package: document, mergeStrategy: 'skip'})};
}
function resign(document: Row, knowledgeRecordsDelta = 0) {
  for (const entry of document.manifest.sections) {
    const bytes = canonicalJson(document.sections[entry.name]); entry.sha256 = sha256(bytes); entry.bytes = Buffer.byteLength(bytes);
    if (entry.name === 'knowledge') entry.records += knowledgeRecordsDelta;
  }
  const manifest = document.manifest;
  manifest.signature.hmac = '0'.repeat(64);
  manifest.signature.hmac = signTenantArtifact(canonicalJson(manifest), configuredTenantKeyResolver(manifest.signature.key_reference, manifest.signature.key_version)!,
    {tenantId: manifest.source_tenant_id, purpose: 'knowledge-package-manifest-v1', keyReference: manifest.signature.key_reference, keyVersion: manifest.signature.key_version});
}

it('preserves signed origin, review history and proof ACL across transfer, requiring a fresh local attestation', async () => {
  const f = await fixture(), exported = f.exportPackage(), metadata = exported.sections.knowledge.provenance;
  expect(exported.manifest.schema_version).toBe('1.3.0'); expect(verifyKnowledgePackage(exported).valid).toBe(true);
  expect(metadata.source_provenance).toEqual(expect.arrayContaining([expect.objectContaining({version_id: f.source.versionId, trust_level: 'verified', content_origin: 'human'})]));
  expect(metadata.source_reviews).toHaveLength(1); expect(metadata.verified_source_links).toHaveLength(1);
  const changed = structuredClone(exported); changed.sections.knowledge.provenance.source_provenance[0].trust_level = 'disputed';
  expect(verifyKnowledgePackage(changed).valid).toBe(false);
  removeSourceCopy(f.tenantId);
  const target = destination(f), result = target.importPackage(exported);
  expect(result.status).toBe('imported'); expect(result.counts).toMatchObject({provenance: {sources: 2, quarantined: 1}});
  const source = getSourceProvenance(target.scope, f.source.documentId)!;
  expect(source).toMatchObject({trust_level: 'unreviewed', content_origin: 'human', reviewed_by: null, reviews: []});
  expect(source.imports[0].snapshot.reviews[0].reason).toContain('이전 환경의 검토');
  expect(source.imports[0].snapshot.provenance).toMatchObject({trust_level: 'verified', reviewed_by: f.principal.principalId});
  expect(verifyProposedClaims(target.scope, f.claims).passed).toBe(false);
  expect(documentVisible(target.scope, f.derived.target_id)).toBe(false);
  expect(getDb().prepare('SELECT stale FROM materialized_pages WHERE tenant_id=? AND id=?').get(target.principal.tenantId, f.page.target_id)!.stale).toBe(1);
  const narrowed = {...target.principal, collectionIds: [f.destination]}, narrowedScope = AuthorizationService.resolveScope(narrowed);
  expect(() => getKnowledgeChangeTarget(narrowed, narrowedScope, 'source', f.derived.target_id)).toThrow('찾을 수 없습니다');
  reviewSourceProvenance(target.principal, target.scope, f.source.documentId, {revision: source.revision, reason: '현재 환경에서 원문과 출처를 다시 확인했습니다.', trust_level: 'verified'});
  const current = getKnowledgeChangeTarget(target.principal, target.scope, 'source', f.derived.target_id);
  const renewed = await submitKnowledgeChange(target.principal, target.scope, {target_type: 'source', target_id: f.derived.target_id,
    base_revision: current.revision, claims: f.claims, request_key: id('renewal')});
  expect(renewed.status).toBe('applied'); expect(renewed.after.current_version).toBe(2);
  const generated = getSourceProvenance(target.scope, f.derived.target_id)!;
  expect(generated.content_origin).toBe('ai_generated'); expect(documentVisible(narrowedScope, f.derived.target_id)).toBe(false);
  expect(() => reviewSourceProvenance(target.principal, target.scope, f.derived.target_id, {revision: generated.revision,
    reason: '이관 자료를 독립 원문으로 바꾸려는 시도입니다.', content_origin: 'human'})).toThrow('근거 계보');
});

it('rejects an incomplete collection export without including out-of-scope proof content', async () => {
  const f = await fixture();
  expect(() => f.exportPackage(f.destination)).toThrow(expect.objectContaining({code: 'PACKAGE_PROVENANCE_SCOPE_INCOMPLETE'}));
  const onlyProof = f.exportPackage(f.sourceCollection);
  expect(onlyProof.sections.knowledge.provenance.documents.map((row: Row) => row.id)).toEqual([f.source.documentId]);
  expect(verifyKnowledgePackage(onlyProof).valid).toBe(true);
});

it('does not export connector permissions as ordinary collection access without destination identity mapping', async () => {
  const f = await fixture();
  getDb().prepare('INSERT INTO connector_items VALUES (?,?,?,?,NULL,1,?,?)').run(f.tenantId, id('connector'), f.source.documentId, f.source.documentId, nowIso(), nowIso());
  expect(() => f.exportPackage()).toThrow(expect.objectContaining({code: 'PACKAGE_SOURCE_ACL_UNMAPPED'}));
  expect(() => f.exportPackage(f.sourceCollection)).toThrow(expect.objectContaining({code: 'PACKAGE_SOURCE_ACL_UNMAPPED'}));
  expect(getDb().prepare('SELECT count(*) AS n FROM knowledge_packages WHERE tenant_id=?').get(f.tenantId)!.n).toBe(0);
});

it('rejects internally inconsistent ancestry even with a valid package signature', async () => {
  const f = await fixture(), exported = f.exportPackage();
  for (const edit of [(p: Row) => {p.source_provenance[0].original_hash = 'a'.repeat(64);},
    (p: Row) => {p.verified_source_links[0].source_version_id = f.derived.after.version_id;},
    (p: Row) => {p.source_provenance.find((row: Row) => row.content_origin === 'ai_generated').content_origin = 'human';},
    (p: Row) => {p.source_reviews[0].tenant_id = 'unrelated';}]) {
    const altered = structuredClone(exported); edit(altered.sections.knowledge.provenance); resign(altered);
    expect(verifyKnowledgePackage(altered)).toMatchObject({valid: false, code: 'PACKAGE_PROVENANCE_INVALID'});
  }
  const missing = structuredClone(exported); missing.sections.knowledge.provenance.verified_source_links = []; resign(missing, -1);
  expect(verifyKnowledgePackage(missing)).toMatchObject({valid: false, code: 'PACKAGE_PROVENANCE_INVALID'});
});

it('keeps destination trust and stale state on skip/replay and preserves earlier import records when re-exported', async () => {
  const f = await fixture(), exported = f.exportPackage();
  reviewSourceProvenance(f.principal, f.scope, f.source.documentId, {revision: getSourceProvenance(f.scope, f.source.documentId)!.revision,
    reason: '추가 자료로 출처 신뢰에 이의가 생겼습니다.', trust_level: 'disputed'});
  const perform = () => importKnowledgePackage({tenantId: f.tenantId, principal: f.principal, correlationId: id('import'), package: exported, mergeStrategy: 'skip'});
  expect(perform().status).toBe('imported'); expect(perform().counts).toMatchObject({provenance: {sources: 0, archived: 0, quarantined: 0}});
  expect(getSourceProvenance(f.scope, f.source.documentId)!.trust_level).toBe('disputed');
  const reexported = f.exportPackage(); expect(reexported.sections.knowledge.provenance.source_imports).toHaveLength(2);
  removeSourceCopy(f.tenantId);
  const target = destination(f); expect(target.importPackage(reexported).status).toBe('imported');
  const imports = getSourceProvenance(target.scope, f.source.documentId)!.imports;
  expect(imports).toHaveLength(2);
  expect(imports.some((receipt: Row) => receipt.snapshot.provenance.trust_level === 'verified')).toBe(true);
  expect(imports.some((receipt: Row) => receipt.snapshot.provenance.trust_level === 'disputed')).toBe(true);
});

it('retains deleted proof metadata so stale imported content can only be reviewed with its original ACL', async () => {
  const f = await fixture();
  deleteDocumentCascade({tenantId: f.tenantId, principalId: f.principal.principalId, documentId: f.source.documentId, correlationId: id('delete')});
  const exported = f.exportPackage(); expect(exported.sections.knowledge.provenance.deleted_evidence_access.length).toBeGreaterThan(0);
  removeSourceCopy(f.tenantId);
  const target = destination(f); expect(target.importPackage(exported).status).toBe('imported');
  const evidence = getDb().prepare('SELECT id FROM evidence WHERE tenant_id=? AND document_id=?').get(target.principal.tenantId, f.derived.target_id)!;
  expect(documentVisible(target.scope, f.derived.target_id)).toBe(false);
  expect(evidenceReadableForReview(target.scope, String(evidence.id))).toBe(true);
  const narrow = AuthorizationService.resolveScope({...target.principal, collectionIds: [f.destination]});
  expect(evidenceReadableForReview(narrow, String(evidence.id))).toBe(false);
});

it('rolls back all imported rows if preserving provenance fails', async () => {
  const f = await fixture(), exported = f.exportPackage(); removeSourceCopy(f.tenantId);
  const target = destination(f), trigger = id('archive_failure');
  getDb().exec(`CREATE TRIGGER ${trigger} BEFORE INSERT ON source_imports WHEN NEW.tenant_id='${target.principal.tenantId}' BEGIN SELECT RAISE(ABORT,'archive-failure'); END`);
  try {
    expect(() => target.importPackage(exported)).toThrow('archive-failure');
    for (const table of ['documents', 'document_versions', 'source_imports', 'verified_source_links', 'knowledge_package_migrations']) {
      expect(getDb().prepare(`SELECT count(*) AS n FROM ${table} WHERE tenant_id=?`).get(target.principal.tenantId)!.n).toBe(0);
    }
  } finally {getDb().exec(`DROP TRIGGER ${trigger}`);}
});

it('verifies old signed packages but requires re-export before importing originals with missing ancestry', async () => {
  const f = await fixture(), legacy = f.exportPackage(), provenance = legacy.sections.knowledge.provenance;
  let removed = 0;
  for (const table of [...provenanceTransferTables, 'source_access']) {removed += provenance[table].length; delete provenance[table];}
  legacy.manifest.sections.find((entry: Row) => entry.name === 'ontology').records -= legacy.sections.ontology.collection_ontologies.length;
  delete legacy.sections.ontology.collection_ontologies;
  legacy.manifest.schema_version = '1.0.0'; legacy.manifest.package_version = '1.0.0'; resign(legacy, -removed);
  expect(verifyKnowledgePackage(legacy).valid).toBe(true);
  const target = destination(f);
  expect(() => target.importPackage(legacy)).toThrow(expect.objectContaining({code: 'PACKAGE_PROVENANCE_UPGRADE_REQUIRED'}));
  const partial = structuredClone(legacy), versionCount = partial.sections.knowledge.provenance.document_versions.length;
  partial.sections.knowledge.provenance.document_versions = []; resign(partial, -versionCount);
  expect(verifyKnowledgePackage(partial).valid).toBe(true);
  expect(() => target.importPackage(partial)).toThrow(expect.objectContaining({code: 'PACKAGE_PROVENANCE_UPGRADE_REQUIRED'}));
  expect(getDb().prepare('SELECT count(*) AS n FROM documents WHERE tenant_id=?').get(target.principal.tenantId)!.n).toBe(0);
});

it('does not attach derived content to an existing proof whose destination ACL has changed', async () => {
  const f = await fixture(), proofPackage = f.exportPackage(f.sourceCollection), fullPackage = f.exportPackage();
  removeSourceCopy(f.tenantId);
  const target = destination(f); expect(target.importPackage(proofPackage).status).toBe('imported');
  getDb().prepare("UPDATE documents SET security_label='public' WHERE tenant_id=? AND id=?").run(target.principal.tenantId, f.source.documentId);
  expect(() => target.importPackage(fullPackage)).toThrow(expect.objectContaining({code: 'PACKAGE_PROVENANCE_CONFLICT'}));
  expect(getDb().prepare('SELECT id FROM documents WHERE tenant_id=? AND id=?').get(target.principal.tenantId, f.derived.target_id)).toBeUndefined();
  expect(getDb().prepare('SELECT count(*) AS n FROM source_imports WHERE tenant_id=? AND package_id=?').get(target.principal.tenantId, fullPackage.manifest.package_id)!.n).toBe(0);
});

it('binds an overwrite approval to current source import history as well as document contents', async () => {
  const f = await fixture(), exported = f.exportPackage();
  const pending = importKnowledgePackage({tenantId: f.tenantId, principal: f.principal, correlationId: id('import'), package: exported, mergeStrategy: 'overwrite'});
  expect(pending.status).toBe('approval_required');
  const skip = importKnowledgePackage({tenantId: f.tenantId, principal: f.principal, correlationId: id('import'), package: exported, mergeStrategy: 'skip'});
  expect(skip.status).toBe('imported');
  expect(getSourceProvenance(f.scope, f.source.documentId)!.trust_level).toBe('verified');
  const response = await request(createApp()).post(`/api/v1/approvals/${pending.approval_id}/decision`)
    .set({'x-tenant-id': f.tenantId, 'x-principal-id': id('second_reviewer'), 'x-roles': 'employee,knowledge-admin', 'x-clearance': 'confidential',
      'x-collections': f.principal.collectionIds.join(','), 'idempotency-key': id('decision')})
    .send({decision: 'approved', reason: 'Preview was captured before this source import history changed.'}).expect(409);
  expect(response.body.code).toBe('KNOWLEDGE_PACKAGE_APPROVAL_BINDING_MISMATCH');
  expect(getDb().prepare('SELECT status FROM knowledge_package_migrations WHERE id=?').get(pending.migration_id as string)!.status).toBe('pending_approval');
});

it('refreshes a cached empty search after importing older source records into an existing collection', async () => {
  const f = await fixture();
  getDb().prepare('DELETE FROM materialized_pages WHERE tenant_id=? AND id=?').run(f.tenantId, f.page.target_id);
  const exported = f.exportPackage(f.sourceCollection);
  const title = exported.sections.knowledge.provenance.documents[0].title;
  removeSourceCopy(f.tenantId);
  const target = destination(f);
  await ingestDocument({tenantId: target.principal.tenantId, principalId: target.principal.principalId, actingPrincipal: target.principal, accessScope: target.scope,
    collectionId: f.sourceCollection, title: '새로 작성한 기록', filename: 'recent.md', mimeType: 'text/markdown', securityLabel: 'internal',
    buffer: Buffer.from('# 새로 작성한 기록\n\n최근 관리 업무 메모입니다.')});
  const search = () => searchKnowledge(title, target.scope, {type: 'fragment', documentIds: [f.source.documentId], collectionId: f.sourceCollection});
  expect(search().total).toBe(0); expect(search().cache).toBe('hit');
  expect(target.importPackage(exported).status).toBe('imported');
  expect(search().total).toBe(1); expect(search().results[0].documentId).toBe(f.source.documentId);
});

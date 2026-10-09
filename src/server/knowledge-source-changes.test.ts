import {afterAll, beforeAll, expect, it, vi} from 'vitest';
import request from 'supertest';
import {config} from './config.js';
import {getDb} from './db.js';
import {id, nowIso} from './id.js';
import {AuthorizationService} from './authz.js';
import {authenticateAgentToken, createAgentConnection} from './agent-auth.js';
import {createApp} from './app.js';
import {ingestDocument, deleteDocumentCascade} from './ingest.js';
import {getSourceProvenance, reviewSourceProvenance} from './source-provenance.js';
import {factVerifier, parseProposedClaims, verifyProposedClaims} from './fact-verifier.js';
import {getKnowledgeChange, getKnowledgeChangeTarget, rollbackKnowledgeChange, submitKnowledgeChange} from './knowledge-changes.js';
import {documentVisible, evidenceReadableForReview, evidenceVisible} from './knowledge-visibility.js';
import {listDocumentPage} from './document-list.js';
import {searchKnowledge} from './search.js';
import {adapterRegistry} from './adapters.js';
import {readDocumentVersion} from './document-comparison.js';
import {listStatements} from './knowledge.js';
import {getEntityTimeline} from './timeline.js';
import type {Principal} from '../shared/types.js';

const auth = config.authMode;
beforeAll(() => {config.authMode = 'local';});
afterAll(() => {config.authMode = auth;});
async function fixture() {
  const userId = id('source_owner'), sourceCollection = id('source_col'), destination = id('output_col'), title = `보존 지침 ${userId}`;
  const principal: Principal = {tenantId: 'acme', principalId: userId, displayName: '검증 담당', roles: ['employee', 'knowledge-curator'],
    collectionIds: [sourceCollection, destination], projectIds: [], clearance: 'confidential', locale: 'ko-KR'};
  getDb().prepare(`INSERT INTO local_users(id,tenant_id,username,email,display_name,password_hash,roles_json,collection_ids_json,project_ids_json,clearance,status,created_at,updated_at)
    VALUES (?,'acme',?,?,'검증 담당','fixture-only',?,?,'[]','confidential','active',?,?)`).run(userId, userId, `${userId}@example.test`, JSON.stringify(principal.roles), JSON.stringify(principal.collectionIds), nowIso(), nowIso());
  const scope = AuthorizationService.resolveScope(principal);
  getDb().prepare("INSERT INTO collections(id,tenant_id,name,description,updated_at) VALUES (?,'acme',?,'fixture',?)").run(destination, destination, nowIso());
  const input = {tenantId: 'acme', principalId: userId, actingPrincipal: principal, accessScope: scope, collectionId: sourceCollection,
    title, filename: 'policy.md', mimeType: 'text/markdown', securityLabel: 'internal' as const, provenance: {actorKind: 'human' as const, contentOrigin: 'human' as const}};
  const source = await ingestDocument({...input, buffer: Buffer.from(`# ${title}\n\n문서 보존 기간은 7일이다.\n\n담당 부서는 운영팀이다.\n\n원문 식별자 ${userId}.`)});
  const review = (changes: Record<string, unknown> = {}) => reviewSourceProvenance(principal, scope, source.documentId, {
    revision: getSourceProvenance(scope, source.documentId)!.revision, reason: '원문 발행 지침과 수집된 자료를 대조했습니다.', trust_level: 'verified', source_class: 'primary', content_origin: 'human', ...changes});
  review();
  const claims = (text = '문서 보존 기간은 7일이다.') => {
    const row = getDb().prepare(`SELECT e.id,f.content,v.content_hash,v.version FROM evidence e JOIN fragments f ON f.tenant_id=e.tenant_id AND f.id=e.fragment_id
      JOIN document_versions v ON v.tenant_id=f.tenant_id AND v.id=f.version_id JOIN documents d ON d.tenant_id=v.tenant_id AND d.id=v.document_id AND d.current_version=v.version
      WHERE d.id=? ORDER BY f.ordinal LIMIT 1`).get(source.documentId)!;
    return parseProposedClaims([{id: 'retention', text, evidence: [{evidence_id: row.id, document_version: row.version, content_hash: row.content_hash, quote: row.content}]}]);
  };
  const proposal = (extra: Record<string, unknown> = {}) => ({target_type: 'source', collection_id: destination, claims: claims(), request_key: id('proposal'), ...extra});
  const update = (targetId: string, extra: Record<string, unknown> = {}) => {
    const {collection_id: _collection, ...value} = proposal(extra);
    return {...value, target_id: targetId, base_revision: getKnowledgeChangeTarget(principal, scope, 'source', targetId).revision};
  };
  return {principal, scope, source, sourceCollection, destination, title, input, claims, review, proposal, update};
}

it('automatically records verified source claims once while preserving derived origin and preventing circular promotion', async () => {
  const f = await fixture(), proposal = f.proposal();
  const [change, replay] = await Promise.all([submitKnowledgeChange(f.principal, f.scope, proposal), submitKnowledgeChange(f.principal, f.scope, proposal)]);
  expect(change.status, JSON.stringify(change.verification)).toBe('applied'); expect(replay).toEqual(change);
  expect(change).toMatchObject({target_type: 'source', source_review: {stale: false}, after: {current_version: 1, collection_id: f.destination, security_label: 'internal'}});
  expect(change.after.normalized_content).toContain('문서 보존 기간은 7일이다.');
  expect(change.after.provenance).toMatchObject({content_origin: 'ai_generated', trust_level: 'unreviewed'});
  expect(JSON.parse(change.after.provenance.derived_from_json)).toContain(`pkp://document/${f.source.documentId}/version/1`);
  expect(await submitKnowledgeChange(f.principal, f.scope, proposal)).toEqual(change);
  const generated = getSourceProvenance(f.scope, change.target_id)!;
  expect(() => reviewSourceProvenance(f.principal, f.scope, change.target_id, {revision: generated.revision, reason: '독립 원문으로 바꾸려고 시도합니다.', content_origin: 'human', trust_level: 'verified'})).toThrow('근거 계보');
  const evidence = getDb().prepare('SELECT e.id,f.content FROM evidence e JOIN fragments f ON f.id=e.fragment_id WHERE e.document_id=?').get(change.target_id)!;
  const circular = verifyProposedClaims(f.scope, parseProposedClaims([{id: 'circular', text: f.claims()[0].text, evidence: [{evidence_id: evidence.id, quote: evidence.content,
    document_version: 1, content_hash: change.after.content_hash}]}]));
  expect(circular.claims[0].reasons).toContain('DERIVED_OR_CIRCULAR_SOURCE');
});

it('requires both destination and original proof access in document reads, SQL counts, pagination and search', async () => {
  const f = await fixture(), change = await submitKnowledgeChange(f.principal, f.scope, f.proposal());
  expect(change.status).toBe('applied');
  const destinationOnly = AuthorizationService.resolveScope({...f.principal, principalId: 'destination-reader', roles: ['employee'], collectionIds: [f.destination]});
  expect(documentVisible(destinationOnly, change.target_id)).toBe(false);
  expect(listDocumentPage(destinationOnly)).toMatchObject({total: 0, documents: [], cursor: null});
  expect(searchKnowledge(f.title, destinationOnly).results).toEqual([]);
  expect(listDocumentPage(f.scope, {collectionId: f.destination}).total).toBe(1);
  getDb().prepare("UPDATE documents SET security_label='restricted' WHERE id=?").run(f.source.documentId);
  expect(documentVisible(f.scope, change.target_id)).toBe(false);
  expect(listDocumentPage(f.scope, {collectionId: f.destination}).total).toBe(0);
  expect(() => getKnowledgeChange(f.principal, f.scope, change.id)).toThrow('찾을 수 없습니다');
});

it('excludes derived knowledge when a proof source is updated or deleted, retaining only ACL-checked review access', async () => {
  const f = await fixture(), change = await submitKnowledgeChange(f.principal, f.scope, f.proposal()), db = getDb();
  expect(change.status).toBe('applied');
  const evidence = String(db.prepare('SELECT id FROM evidence WHERE document_id=?').get(change.target_id)!.id), pageId = id('lineage_page');
  db.prepare(`INSERT INTO materialized_pages(id,tenant_id,page_type,slug,title,summary,body_json,evidence_ids_json,generator_version,source_snapshot,stale,status,security_label,created_at,updated_at)
    VALUES (?,'acme','wiki',?,'연결된 지식','연결된 지식','{"sections":["원문에 연결된 메모"]}',?,'fixture','fixture',0,'published','internal',?,?)`)
    .run(pageId, pageId, JSON.stringify([evidence]), nowIso(), nowIso());
  await ingestDocument({...f.input, documentId: f.source.documentId, expectedVersion: 1, buffer: Buffer.from(`# ${f.title}\n\n문서 보존 기간은 14일이다.`)});
  expect(getKnowledgeChange(f.principal, f.scope, change.id).source_review).toMatchObject({stale: true, reason: 'SOURCE_CHANGED'});
  expect(documentVisible(f.scope, change.target_id)).toBe(false); expect(evidenceVisible(f.scope, evidence)).toBe(false);
  expect(evidenceReadableForReview(f.scope, evidence)).toBe(true);
  expect(db.prepare('SELECT stale FROM materialized_pages WHERE id=?').get(pageId)!.stale).toBe(1);
  expect(listDocumentPage(f.scope, {collectionId: f.destination}).total).toBe(0);
  expect(getKnowledgeChangeTarget(f.principal, f.scope, 'source', change.target_id).snapshot.normalized_content).toContain('7일');
  deleteDocumentCascade({tenantId: 'acme', principalId: f.principal.principalId, documentId: f.source.documentId, correlationId: id('delete')});
  expect(documentVisible(f.scope, change.target_id)).toBe(false); expect(evidenceReadableForReview(f.scope, evidence)).toBe(true);
  expect((await rollbackKnowledgeChange(f.principal, f.scope, change.id)).status).toBe('rolled_back');
});

it('requires a new verified version after source-trust changes even if regenerated bytes are identical', async () => {
  const f = await fixture(), change = await submitKnowledgeChange(f.principal, f.scope, f.proposal());
  f.review({trust_level: 'disputed'});
  expect(getKnowledgeChange(f.principal, f.scope, change.id).source_review).toMatchObject({stale: true, reason: 'SOURCE_TRUST_CHANGED'});
  expect(documentVisible(f.scope, change.target_id)).toBe(false);
  f.review(); expect(documentVisible(f.scope, change.target_id)).toBe(false);
  const repaired = await submitKnowledgeChange(f.principal, f.scope, f.update(change.target_id));
  expect(repaired.status, JSON.stringify(repaired.verification)).toBe('applied');
  expect(repaired.after).toMatchObject({current_version: 2, content_hash: change.after.content_hash});
  expect(repaired.source_review.stale).toBe(false); expect(documentVisible(f.scope, change.target_id)).toBe(true);
  const restored = await rollbackKnowledgeChange(f.principal, f.scope, repaired.id);
  expect(restored.status).toBe('rolled_back');
  expect(getDb().prepare('SELECT current_version FROM documents WHERE id=?').get(change.target_id)!.current_version).toBe(3);
  expect(documentVisible(f.scope, change.target_id)).toBe(false); // The old version keeps its stale proof record.
});

it('restores exact original bytes as a new version, preserves history and rejects intervening edits', async () => {
  const f = await fixture(), original = Buffer.from(`# 사용자 기록 ${f.principal.principalId}\n\n보존할 원래 문장입니다.\n`);
  const target = await ingestDocument({...f.input, collectionId: f.destination, title: `사용자 기록 ${f.principal.principalId}`, buffer: original});
  const change = await submitKnowledgeChange(f.principal, f.scope, f.update(target.documentId));
  expect(change.status, JSON.stringify(change.verification)).toBe('applied'); expect(change.after.current_version).toBe(2);
  const [one, two] = await Promise.all([rollbackKnowledgeChange(f.principal, f.scope, change.id), rollbackKnowledgeChange(f.principal, f.scope, change.id)]);
  expect(one.status).toBe('rolled_back'); expect(two).toEqual(one);
  expect(getDb().prepare('SELECT current_version,content_hash FROM documents WHERE id=?').get(target.documentId)).toMatchObject({current_version: 3, content_hash: target.contentHash});
  const reapplied = await submitKnowledgeChange(f.principal, f.scope, f.update(target.documentId));
  expect(reapplied.status).toBe('applied');
  await ingestDocument({...f.input, documentId: target.documentId, collectionId: f.destination, expectedVersion: 4, buffer: Buffer.from(`${original.toString()}\n사용자가 나중에 편집했습니다.`)});
  await expect(rollbackKnowledgeChange(f.principal, f.scope, reapplied.id)).rejects.toMatchObject({code: 'ROLLBACK_CONFLICT'});
});

it('holds self-referential and inaccessible-destination changes and rolls back a failure recording source lineage', async () => {
  const f = await fixture();
  const self = await submitKnowledgeChange(f.principal, f.scope, f.update(f.source.documentId));
  expect(self.status).toBe('held'); expect(self.verification.hold_reasons).toContain('SELF_REFERENTIAL_SOURCE');
  const denied = await submitKnowledgeChange(f.principal, f.scope, f.proposal({collection_id: 'col_security'}));
  expect(denied.status).toBe('held'); expect(denied.verification.hold_reasons).toContain('TARGET_UNAVAILABLE');
  const db = getDb(); db.exec("CREATE TEMP TRIGGER fail_lineage_record BEFORE INSERT ON verified_source_versions BEGIN SELECT RAISE(ABORT,'lineage record failure'); END");
  try {
    const failed = await submitKnowledgeChange(f.principal, f.scope, f.proposal());
    expect(failed.status).toBe('held'); expect(failed.verification.hold_reasons).toContain('SOURCE_WRITE_FAILED');
    expect(db.prepare('SELECT count(*) AS n FROM documents WHERE collection_id=?').get(f.destination)!.n).toBe(0);
  } finally {db.exec('DROP TRIGGER fail_lineage_record');}
});

it('rechecks a changed proof before writing the derived source', async () => {
  const f = await fixture();
  const mock = vi.spyOn(factVerifier, 'verify').mockImplementationOnce(async (scope, claims, asOf) => {
    const verified = verifyProposedClaims(scope, claims, asOf); f.review({trust_level: 'disputed'}); return verified;
  });
  try {
    const held = await submitKnowledgeChange(f.principal, f.scope, f.proposal());
    expect(held.status).toBe('held'); expect(held.verification.hold_reasons).toContain('SOURCE_CHANGED_DURING_VERIFICATION');
    expect(listDocumentPage(f.scope, {collectionId: f.destination}).total).toBe(0);
  } finally {mock.mockRestore();}
});

it('supports the same create/read/update proposal contract through remote REST and MCP', async () => {
  const f = await fixture(), app = createApp(), connection = createAgentConnection(f.principal, {name: '원문 변경 검사', scopes: ['knowledge:read', 'knowledge:propose']});
  const auth = `Bearer ${connection.access_token}`, proposal = f.proposal();
  const created = (await request(app).post('/api/v1/knowledge-changes').set('Authorization', auth).send(proposal).expect(201)).body;
  const rpc = async (name: string, args: Record<string, unknown>) => (await request(app).post('/mcp').set('Authorization', auth).send({jsonrpc: '2.0', id: id('rpc'), method: 'tools/call', params: {name, arguments: args}}).expect(200)).body;
  expect((await rpc('knowledge.propose_change', proposal)).result.structuredContent.data).toEqual(created);
  const target = (await request(app).get(`/api/v1/knowledge-change-targets/source/${created.target_id}`).set('Authorization', auth).expect(200)).body;
  expect((await rpc('knowledge.get_change_target', {target_type: 'source', target_id: created.target_id})).result.structuredContent.data).toEqual(target);
  const updated = await rpc('knowledge.propose_change', {target_type: 'source', target_id: created.target_id, base_revision: target.revision,
    claims: f.claims('담당 부서는 운영팀이다.'), request_key: id('update')});
  expect(updated.result.structuredContent.data).toMatchObject({status: 'applied', after: {current_version: 2}});
  await request(app).post(`/api/v1/knowledge-changes/${created.id}/rollback`).set('Authorization', auth).send({}).expect(403);
});

it('expires current knowledge but keeps an explicitly dated source within its original validity window', async () => {
  const f = await fixture(), at = Date.now();
  vi.useFakeTimers({toFake: ['Date']}); vi.setSystemTime(at);
  try {
    f.review({valid_from: new Date(at - 60_000).toISOString(), valid_to: new Date(at + 60_000).toISOString()});
    const current = await submitKnowledgeChange(f.principal, f.scope, f.proposal());
    const historical = await submitKnowledgeChange(f.principal, f.scope, f.proposal({as_of: new Date(at).toISOString()}));
    expect(current.status).toBe('applied'); expect(historical.status).toBe('applied');
    const search = () => searchKnowledge(f.title, f.scope, {collectionId: f.destination, type: 'fragment', limit: 1});
    expect(search().total).toBe(2); expect(search().cache).toBe('hit');
    vi.setSystemTime(at + 60_001);
    expect(getKnowledgeChange(f.principal, f.scope, current.id).source_review).toMatchObject({stale: true, reason: 'SOURCE_TIME_CHANGED', is_current: true});
    expect(documentVisible(f.scope, current.target_id)).toBe(false);
    expect(documentVisible(f.scope, historical.target_id)).toBe(true);
    expect(listDocumentPage(f.scope, {collectionId: f.destination}).documents.map(row => row.document_id)).toEqual([historical.target_id]);
    expect(search().total).toBe(1); expect(search().results[0].documentId).toBe(historical.target_id);
    const expired = await submitKnowledgeChange(f.principal, f.scope, f.proposal());
    expect(expired.status).toBe('held'); expect(expired.verification.claims[0].reasons).toContain('SOURCE_TIME_MISMATCH');
  } finally {vi.useRealTimers();}
});

it('invalidates cached historical claims after proof expiry even when their document has a newer manual version', async () => {
  const f = await fixture(), at = Date.now();
  vi.useFakeTimers({toFake: ['Date']}); vi.setSystemTime(at);
  try {
    f.review({valid_from: new Date(at - 60_000).toISOString(), valid_to: new Date(at + 60_000).toISOString()});
    const generated = await submitKnowledgeChange(f.principal, f.scope, f.proposal());
    const evidenceId = getDb().prepare('SELECT id FROM evidence WHERE document_id=?').get(generated.target_id)!.id;
    vi.setSystemTime(at + 1);
    await ingestDocument({...f.input, collectionId: f.destination, documentId: generated.target_id, expectedVersion: 1,
      buffer: Buffer.from(`사용자가 별도로 작성한 새 메모 ${f.principal.principalId}`)});
    const entityId = id('historical_claim'), liveEntityId = id('current_claim'), name = `과거 확인 사항 ${entityId}`;
    const liveEvidenceId = getDb().prepare('SELECT id FROM evidence WHERE document_id=?').get(f.source.documentId)!.id;
    for (const [entity, proof] of [[entityId, evidenceId], [liveEntityId, liveEvidenceId]]) getDb().prepare(`INSERT INTO entities(id,tenant_id,type,name,status,security_label,evidence_id,created_at,updated_at)
      VALUES (?,'acme','Rule',?,'published','internal',?,?,?)`).run(entity, name, proof, nowIso(), nowIso());
    const initial = searchKnowledge(name, f.scope, {type: 'entity'});
    expect(initial.total).toBe(2);
    const offset = initial.results.findIndex(row => row.id === liveEntityId);
    expect(offset).toBeGreaterThanOrEqual(0);
    const search = () => searchKnowledge(name, f.scope, {type: 'entity', limit: 1, offset});
    expect(search().results[0].id).toBe(liveEntityId); expect(search().cache).toBe('hit');
    vi.setSystemTime(at + 60_001);
    expect(documentVisible(f.scope, generated.target_id)).toBe(true);
    expect(search().total).toBe(1);
    expect(search().results.map(row => row.id)).not.toContain(entityId);
  } finally {vi.useRealTimers();}
});

it('rechecks proofs and the target after writing an object and before committing document or lineage rows', async () => {
  const store = adapterRegistry.resolve('objectStore'), write = store.write.bind(store);
  for (const mutation of ['proof', 'target'] as const) {
    const f = await fixture();
    const target = mutation === 'target' ? await ingestDocument({...f.input, collectionId: f.destination, buffer: Buffer.from(`개인 메모 ${f.principal.principalId}`)}) : null;
    const proposal = target ? f.update(target.documentId) : f.proposal();
    const mock = vi.spyOn(store, 'write').mockImplementationOnce((...args) => {
      const saved = write(...args);
      if (target) getDb().prepare("UPDATE documents SET title='사용자가 먼저 수정한 제목' WHERE id=?").run(target.documentId);
      else f.review({trust_level: 'disputed'});
      return saved;
    });
    try {
      const held = await submitKnowledgeChange(f.principal, f.scope, proposal);
      expect(held.status).toBe('held');
      expect(held.verification.hold_reasons).toContain(target ? 'TARGET_REVISION_CHANGED' : 'SOURCE_CHANGED_DURING_VERIFICATION');
      expect(getDb().prepare('SELECT count(*) AS n FROM verified_source_versions WHERE change_id=?').get(held.id)!.n).toBe(0);
      if (target) expect(getDb().prepare('SELECT current_version,title FROM documents WHERE id=?').get(target.documentId))
        .toMatchObject({current_version: 1, title: '사용자가 먼저 수정한 제목'});
      else expect(listDocumentPage(f.scope, {collectionId: f.destination}).total).toBe(0);
    } finally {mock.mockRestore();}
  }
});

it('retains original proof ACLs on historical text, fragments, evidence and version metadata after a manual replacement', async () => {
  const f = await fixture(), change = await submitKnowledgeChange(f.principal, f.scope, f.proposal()), db = getDb();
  const oldEvidence = db.prepare('SELECT id,fragment_id FROM evidence WHERE document_id=?').get(change.target_id)!;
  await ingestDocument({...f.input, collectionId: f.destination, documentId: change.target_id, expectedVersion: 1,
    buffer: Buffer.from(`# 새 개인 기록 ${f.principal.principalId}\n\n현재 개인 메모는 독립적으로 작성했습니다.`)});
  const limited = AuthorizationService.resolveScope({...f.principal, principalId: 'history-reader', roles: ['employee'], collectionIds: [f.destination]});
  expect(documentVisible(limited, change.target_id)).toBe(true);
  expect(evidenceVisible(limited, String(oldEvidence.id))).toBe(false);
  expect(evidenceReadableForReview(limited, String(oldEvidence.id))).toBe(false);
  expect(() => readDocumentVersion(limited, {document_id: change.target_id, version: 1})).toThrow('찾을 수 없습니다');
  expect(readDocumentVersion(f.scope, {document_id: change.target_id, version: 1}).normalized_content).toContain('7일');
  const entityId = id('history_project'), statementId = id('history_claim');
  db.prepare(`INSERT INTO entities(id,tenant_id,type,name,created_at,updated_at) VALUES (?,'acme','Project','검토 이력',?,?)`).run(entityId, nowIso(), nowIso());
  db.prepare(`INSERT INTO statements(id,tenant_id,subject_id,predicate,object_text,knowledge_type,knowledge_status,confidence,evidence_ids_json,security_label,created_at)
    VALUES (?,'acme',?,'history.note','문서 보존 기간은 7일이다.','Claim','approved',1,?,'internal',?)`)
    .run(statementId, entityId, JSON.stringify([oldEvidence.id]), nowIso());
  expect(listStatements(f.scope, {subjectId: entityId}).map(row => row.id)).toEqual([statementId]);
  expect(listStatements(limited, {subjectId: entityId})).toEqual([]);
  expect(getEntityTimeline(f.scope, entityId).some(event => event.source_reference.resource_id === statementId)).toBe(true);
  expect(getEntityTimeline(limited, entityId)).toEqual([]);
  const connection = createAgentConnection(f.principal, {name: '제한된 이력 확인', scopes: ['knowledge:read'], collection_ids: [f.destination]});
  const app = createApp(), auth = `Bearer ${connection.access_token}`;
  const conflictId = id('history_conflict'), peerId = id('history_peer');
  db.prepare(`INSERT INTO statements(id,tenant_id,subject_id,predicate,object_text,knowledge_type,knowledge_status,confidence,evidence_ids_json,security_label,created_at)
    SELECT ?,tenant_id,subject_id,predicate,'검토 중인 반대 주장',knowledge_type,knowledge_status,confidence,evidence_ids_json,security_label,created_at FROM statements WHERE id=?`).run(peerId, statementId);
  db.prepare("INSERT INTO conflicts(id,tenant_id,statement_ids_json,summary,created_at) VALUES (?,'acme',?,'비공개 원문의 상충 내용',?)")
    .run(conflictId, JSON.stringify([statementId, peerId]), nowIso());
  const headers = {'x-principal-id': f.principal.principalId, 'x-roles': 'knowledge-curator', 'x-clearance': 'confidential', 'x-collections': f.destination};
  config.authMode = 'demo';
  try {
    const owner = await request(app).get('/api/v1/conflicts').set({...headers, 'x-collections': `${f.sourceCollection},${f.destination}`}).expect(200);
    expect(owner.body.conflicts.some((row: {id: string}) => row.id === conflictId)).toBe(true);
    const restricted = await request(app).get('/api/v1/conflicts').set(headers).expect(200);
    expect(JSON.stringify(restricted.body)).not.toContain(conflictId);
    await request(app).patch(`/api/v1/statements/${statementId}/status`).set(headers).send({status: 'published'}).expect(404);
  } finally {config.authMode = 'local';}
  await request(app).get(`/api/v1/documents/${change.target_id}/versions/1`).set('Authorization', auth).expect(404);
  // Raw evidence REST reads are outside the Agent allowlist; MCP below exercises the evidence ACL.
  await request(app).get(`/api/v1/evidence/${oldEvidence.id}`).set('Authorization', auth).expect(403);
  const document = (await request(app).get(`/api/v1/documents/${change.target_id}`).set('Authorization', auth).expect(200)).body;
  expect(document.versions.map((v: {version: number}) => v.version)).toEqual([2]);
  for (const [name, args] of [['document.get_fragment', {fragment_id: oldEvidence.fragment_id}], ['evidence.trace', {evidence_id: oldEvidence.id}]] as const) {
    const rpc = (await request(app).post('/mcp').set('Authorization', auth).send({jsonrpc: '2.0', id: id('rpc'), method: 'tools/call', params: {name, arguments: args}}).expect(200)).body;
    expect(rpc.error?.data.code, JSON.stringify(rpc)).toBe('RESOURCE_NOT_FOUND');
    expect(JSON.stringify(rpc)).not.toContain('문서 보존 기간은 7일이다.');
  }
  const versions = (await request(app).post('/mcp').set('Authorization', auth).send({jsonrpc: '2.0', id: id('rpc'), method: 'tools/call',
    params: {name: 'document.get_versions', arguments: {document_id: change.target_id}}}).expect(200)).body;
  expect(versions.result.structuredContent.data.map((v: {version: number}) => v.version)).toEqual([2]);
  deleteDocumentCascade({tenantId: 'acme', principalId: f.principal.principalId, documentId: change.target_id, correlationId: id('delete')});
  expect(evidenceReadableForReview(limited, String(oldEvidence.id))).toBe(false);
  expect(evidenceReadableForReview(f.scope, String(oldEvidence.id))).toBe(true);
  expect(listStatements(limited, {subjectId: entityId})).toEqual([]);
  expect(getEntityTimeline(limited, entityId)).toEqual([]);
});

it('invalidates the original attestation without staling knowledge from an unrelated newer manual version', async () => {
  const f = await fixture(), change = await submitKnowledgeChange(f.principal, f.scope, f.proposal()), db = getDb();
  const manual = await ingestDocument({...f.input, collectionId: f.destination, documentId: change.target_id, expectedVersion: 1,
    buffer: Buffer.from(`개인이 독립적으로 작성한 새 내용 ${f.principal.principalId}`)});
  const evidence = db.prepare('SELECT e.id FROM evidence e JOIN fragments f ON f.id=e.fragment_id WHERE f.version_id=?').get(manual.versionId)!.id;
  const pageId = id('manual_page');
  db.prepare(`INSERT INTO materialized_pages(id,tenant_id,page_type,slug,title,summary,body_json,evidence_ids_json,generator_version,source_snapshot,stale,status,security_label,created_at,updated_at)
    VALUES (?,'acme','wiki',?,'새 기록','새 기록','{}',?,'fixture','fixture',0,'published','internal',?,?)`)
    .run(pageId, pageId, JSON.stringify([evidence]), nowIso(), nowIso());
  f.review({trust_level: 'disputed'});
  expect(getKnowledgeChange(f.principal, f.scope, change.id).source_review).toMatchObject({stale: true, is_current: false});
  expect(documentVisible(f.scope, change.target_id)).toBe(true);
  expect(db.prepare('SELECT stale FROM materialized_pages WHERE id=?').get(pageId)!.stale).toBe(0);
});

it('propagates connector proof permission revocation and holds edits of connector-managed targets', async () => {
  const f = await fixture(), change = await submitKnowledgeChange(f.principal, f.scope, f.proposal()), db = getDb();
  const connectorId = id('connector');
  const manage = (documentId: string) => db.prepare(`INSERT INTO connector_items VALUES ('acme',?,?,?,NULL,1,?,?)`)
    .run(connectorId, documentId, documentId, nowIso(), nowIso());
  const grant = (documentId: string) => db.prepare(`INSERT INTO resource_acl VALUES ('acme','document',?,?,?,?,'read',?,?)`)
    .run(documentId, f.principal.principalId, f.principal.principalId, connectorId, nowIso(), nowIso());
  manage(f.source.documentId); grant(f.source.documentId);
  expect(documentVisible(f.scope, change.target_id)).toBe(true);
  const credentials = createAgentConnection(f.principal, {name: '연결기 근거 조회', scopes: ['knowledge:read']});
  const remoteScope = AuthorizationService.resolveScope(authenticateAgentToken(credentials.access_token));
  const search = () => searchKnowledge(f.title, remoteScope, {collectionId: f.destination, type: 'fragment'});
  expect(search().total).toBe(1); expect(search().cache).toBe('hit');
  db.prepare('DELETE FROM resource_acl WHERE connector_id=?').run(connectorId);
  expect(search().total).toBe(0); expect(search().results).toEqual([]);
  expect(documentVisible(f.scope, change.target_id)).toBe(false);
  expect(listDocumentPage(f.scope, {collectionId: f.destination}).total).toBe(0);
  expect(() => getKnowledgeChange(f.principal, f.scope, change.id)).toThrow('찾을 수 없습니다');
  grant(f.source.documentId); manage(change.target_id); grant(change.target_id);
  const held = await submitKnowledgeChange(f.principal, f.scope, f.update(change.target_id));
  expect(held.status).toBe('held'); expect(held.verification.hold_reasons).toContain('TARGET_MANAGED_BY_CONNECTOR');
});

it('does not reveal an earlier private proof through before/after snapshots after replacing it with a readable proof', async () => {
  const f = await fixture(), change = await submitKnowledgeChange(f.principal, f.scope, f.proposal());
  const replacementProof = await ingestDocument({...f.input, collectionId: f.destination,
    buffer: Buffer.from(`# 독립 원문 ${f.principal.principalId}\n\n담당 부서는 운영팀이다.`)});
  reviewSourceProvenance(f.principal, f.scope, replacementProof.documentId, {revision: getSourceProvenance(f.scope, replacementProof.documentId)!.revision,
    reason: '독립적으로 발행된 별도 원문을 대조했습니다.', trust_level: 'verified', source_class: 'primary', content_origin: 'human'});
  const anchor = getDb().prepare('SELECT e.id,f.content FROM evidence e JOIN fragments f ON f.id=e.fragment_id WHERE f.version_id=?').get(replacementProof.versionId)!;
  const updated = await submitKnowledgeChange(f.principal, f.scope, f.update(change.target_id, {claims: [{id: 'department', text: '담당 부서는 운영팀이다.',
    evidence: [{evidence_id: anchor.id, document_version: 1, content_hash: replacementProof.contentHash, quote: anchor.content}]}]}));
  expect(updated.status).toBe('applied');
  const limited = AuthorizationService.resolveScope({...f.principal, collectionIds: [f.destination]});
  expect(documentVisible(limited, change.target_id)).toBe(true);
  expect(() => getKnowledgeChange(f.principal, limited, updated.id)).toThrow('찾을 수 없습니다');
  expect(getKnowledgeChange(f.principal, f.scope, updated.id).before.normalized_content).toContain('7일');
});

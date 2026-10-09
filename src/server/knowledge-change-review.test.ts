import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createApp } from './app.js';
import { createAgentConnection } from './agent-auth.js';
import { AuthorizationService } from './authz.js';
import { config } from './config.js';
import { closeDb, getDb, migrateReviewResolutionKinds } from './db.js';
import { factConflictReference } from './fact-conflicts.js';
import { id, nowIso } from './id.js';
import { ingestDocument } from './ingest.js';
import { getKnowledgeChange, rollbackKnowledgeChange, submitKnowledgeChange } from './knowledge-changes.js';
import { createLocalSession } from './local-auth.js';
import { getReviewItem, listReviewItems, recheckReviewChange, reviewItem } from './review-queue.js';
import { getSourceProvenance, reviewSourceProvenance } from './source-provenance.js';
import { cancelTask, recoverTaskQueue, retryTask } from './task-runtime.js';
import type { Principal } from '../shared/types.js';

const app = createApp(), previousMode = config.authMode;
beforeAll(() => { config.authMode = 'local'; });
afterAll(() => { config.authMode = previousMode; });
async function fixture(wrong = false) {
  const userId = id('review_owner');
  const principal: Principal = {tenantId: 'acme', principalId: userId, displayName: '검수자', roles: ['employee','knowledge-curator'],
    collectionIds: [id('review_collection')], projectIds: [], clearance: 'confidential', locale: 'ko-KR'};
  const scope = AuthorizationService.resolveScope(principal);
  getDb().prepare(`INSERT INTO local_users (id,tenant_id,username,email,display_name,password_hash,roles_json,collection_ids_json,project_ids_json,
    clearance,status,created_at,updated_at) VALUES (?,'acme',?,?,'검수자','test-only',?,?,'[]','confidential','active',?,?)`)
    .run(userId, userId, `${userId}@example.test`, JSON.stringify(principal.roles), JSON.stringify(principal.collectionIds), nowIso(), nowIso());
  const cookie = `paikp_session=${createLocalSession(userId).token}`;
  const input = {tenantId: 'acme', principalId: userId, actingPrincipal: principal, accessScope: scope, collectionId: principal.collectionIds[0],
    title: `검토 지침 ${userId}`, filename: 'review.md', mimeType: 'text/markdown'};
  const doc = await ingestDocument({...input, buffer: Buffer.from(`# ${input.title}\n\n검토 장비의 점검 간격은 7일이다.`)});
  const evidence = getDb().prepare('SELECT e.id,f.content FROM evidence e JOIN fragments f ON f.id=e.fragment_id WHERE e.document_id=?').get(doc.documentId)!;
  const proposal = {target_type: 'wiki', title: input.title, request_key: id('proposal'), claims: [{id: 'interval',
    text: `검토 장비의 점검 간격은 ${wrong ? '70' : '7'}일이다.`, evidence: [{evidence_id: evidence.id, document_version: 1, content_hash: doc.contentHash, quote: evidence.content}]}]};
  const held = await submitKnowledgeChange(principal, scope, proposal);
  expect(held.status).toBe('held');
  const trust = () => reviewSourceProvenance(principal, scope, doc.documentId, {revision: getSourceProvenance(scope, doc.documentId)!.revision,
    trust_level: 'verified', source_class: 'primary', content_origin: 'human', reason: '원문 발행 기록과 수집된 내용을 대조했습니다.'});
  const item = () => getReviewItem(principal, scope, 'change', held.id);
  return {principal, scope, cookie, input, doc, held, trust, item};
}
async function finished(taskId: string) {
  await vi.waitFor(() => expect(getDb().prepare('SELECT status FROM tasks WHERE id=?').get(taskId)?.status).not.toMatch(/^(queued|running)$/), {timeout: 10000, interval: 20});
}

it('migrates existing review decisions and indexes without losing their reasons or constraints', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`CREATE TABLE review_resolutions (id TEXT PRIMARY KEY,item_type TEXT CHECK(item_type IN ('feedback','gap','stale')),reason TEXT);
      CREATE INDEX review_by_type ON review_resolutions(item_type);
      INSERT INTO review_resolutions VALUES ('old','stale','이전 판단 근거');`);
    migrateReviewResolutionKinds(db); migrateReviewResolutionKinds(db);
    expect(db.prepare('SELECT * FROM review_resolutions WHERE id=?').get('old')).toMatchObject({item_type: 'stale', reason: '이전 판단 근거'});
    db.prepare('INSERT INTO review_resolutions VALUES (?,?,?)').run('new','change','보류 검토');
    expect(() => db.prepare('INSERT INTO review_resolutions VALUES (?,?,?)').run('bad','unknown','test')).toThrow();
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name='review_by_type'").get()).toBeTruthy();
  } finally { db.close(); }
});

it('lists held changes under current curator/source permissions and redacts lost conflict sources', async () => {
  const f = await fixture();
  const conflict = await ingestDocument({...f.input, title: '비공개로 전환할 상충 근거', buffer: Buffer.from('# 상충 자료\n\n점검 조건을 추가로 확인해야 한다.')});
  const ref = getDb().prepare(`SELECT e.id AS evidence_id,e.document_id,f.content,f.version_id,v.version,v.content_hash
    FROM evidence e JOIN fragments f ON f.id=e.fragment_id JOIN document_versions v ON v.id=f.version_id WHERE e.document_id=?`).get(conflict.documentId)!;
  const verification = f.held.verification;
  verification.claims[0].conflicts = [factConflictReference('acme', ref)];
  getDb().prepare('UPDATE knowledge_changes SET verification_json=? WHERE id=?').run(JSON.stringify(verification), f.held.id);
  const listed = (await request(app).get('/api/v1/review-queue?type=change&status=open').set('Cookie', f.cookie).expect(200)).body;
  expect(listed.items).toHaveLength(1);
  expect(listed.items[0].change.verification.claims[0].conflict_comparisons[0]).toMatchObject({document_id: conflict.documentId, state: 'current'});
  const alias = id('corpus');
  getDb().prepare(`INSERT INTO evidence (id,tenant_id,document_id,fragment_id,quote,location,confidence,source_authority,security_label,created_at)
    SELECT ?,tenant_id,document_id,fragment_id,quote,location,confidence,source_authority,security_label,created_at FROM evidence WHERE id=?`).run(alias, ref.evidence_id);
  verification.claims[0].conflicts.push({...verification.claims[0].conflicts[0], evidence_id: alias});
  getDb().prepare('UPDATE knowledge_changes SET verification_json=? WHERE id=?').run(JSON.stringify(verification), f.held.id);
  expect(f.item().change.verification.claims[0].conflict_comparisons).toHaveLength(1);
  getDb().prepare("UPDATE documents SET security_label='restricted' WHERE id=?").run(conflict.documentId);
  const hidden = f.item();
  expect(hidden.change.verification.claims[0].conflict_comparisons).toEqual([{state: 'unavailable'}]);
  expect(JSON.stringify(hidden)).not.toContain(conflict.documentId);
  expect(JSON.stringify(hidden)).not.toContain('비공개로 전환할 상충 근거');
  const employee = {...f.principal, roles: ['employee']}, employeeScope = AuthorizationService.resolveScope(employee);
  expect(listReviewItems(employee, employeeScope, {type: 'change'}).items).toEqual([]);
  expect(() => getReviewItem(employee, employeeScope, 'change', f.held.id)).toThrow('검토 항목을 찾을 수 없습니다.');
  getDb().prepare("UPDATE documents SET security_label='restricted' WHERE id=?").run(f.doc.documentId);
  await request(app).get(`/api/v1/review-queue/change/${f.held.id}`).set('Cookie', f.cookie).expect(404);
  expect(listReviewItems(f.principal, f.scope, {type: 'change', status: 'all'}).items).toEqual([]);
});

it('records review closure without changing held knowledge and rejects stale or forged publishing decisions', async () => {
  const f = await fixture(true), initial = f.item();
  const closed = await request(app).patch(`/api/v1/review-queue/change/${f.held.id}`).set('Cookie', f.cookie)
    .send({revision: initial.revision, status: 'resolved', reason: '숫자가 원문과 달라 반영하지 않고 검토를 종료합니다.'}).expect(200);
  expect(closed.body).toMatchObject({status: 'resolved', automatically_resolved: false, change: {status: 'held', target_id: null}});
  expect(getKnowledgeChange(f.principal, f.scope, f.held.id).status).toBe('held');
  await request(app).patch(`/api/v1/review-queue/change/${f.held.id}`).set('Cookie', f.cookie)
    .send({revision: initial.revision, status: 'open', reason: '이전 버전으로 다시 열기'}).expect(409);
  await request(app).patch(`/api/v1/review-queue/change/${f.held.id}`).set('Cookie', f.cookie)
    .send({revision: closed.body.revision, status: 'resolved', reason: '다른 반영 결과를 임의로 연결', replacement_id: 'unrelated'}).expect(400);
  await request(app).post(`/api/v1/review-queue/change/${f.held.id}/recheck`).set('Cookie', f.cookie)
    .send({revision: closed.body.revision, request_key: id('attempt'), claims: [], supported: true}).expect(400);
  expect(getDb().prepare("SELECT count(*) AS n FROM audit_log WHERE action='knowledge.change.auto_apply' AND resource_id=?").get(f.held.id)?.n).toBe(0);
});

it('persists one recheck across connection reopening and request replay, applies only after verification and reopens after rollback', async () => {
  const f = await fixture(); f.trust();
  const input = {revision: f.item().revision, request_key: id('recheck')};
  const accepted = recheckReviewChange(f.principal, f.scope, f.held.id, input);
  closeDb(); recoverTaskQueue();
  const repeated = recheckReviewChange(f.principal, f.scope, f.held.id, input);
  expect(repeated.task_id).toBe(accepted.task_id);
  expect(() => recheckReviewChange(f.principal, f.scope, f.held.id, {...input, revision: f.item().revision})).toThrow('같은 요청 키로 다른 검토');
  expect(() => reviewItem(f.principal, f.scope, 'change', f.held.id, {revision: f.item().revision, status: 'resolved', reason: '실행 중 강제 종료 시도'})).toThrow('진행 중인 재검증');
  await finished(accepted.task_id);
  const result = f.item();
  expect(result.recheck.result.status, JSON.stringify(result.recheck.result.verification)).toBe('applied');
  expect(result).toMatchObject({status: 'resolved', automatically_resolved: true, change: {status: 'held'}, recheck: {status: 'succeeded', result: {status: 'applied'}, applied_and_current: true}});
  expect(recheckReviewChange(f.principal, f.scope, f.held.id, input).task_id).toBe(accepted.task_id);
  expect(getDb().prepare('SELECT count(*) AS n FROM knowledge_change_rechecks WHERE change_id=?').get(f.held.id)?.n).toBe(1);
  expect(getDb().prepare("SELECT count(*) AS n FROM audit_log WHERE action='knowledge.change.auto_apply' AND resource_id=?").get(result.recheck.result.id)?.n).toBe(1);
  expect(listReviewItems(f.principal, f.scope, {type: 'change', status: 'open'}).items).toEqual([]);
  await rollbackKnowledgeChange(f.principal, f.scope, result.recheck.result.id);
  expect(f.item()).toMatchObject({status: 'open', automatically_resolved: false, recheck: {result: {status: 'rolled_back'}}});
});

it('keeps a false claim held after rechecking, links the result to one review item and prevents concurrent retries', async () => {
  const f = await fixture(true); f.trust();
  const accepted = (await request(app).post(`/api/v1/review-queue/change/${f.held.id}/recheck`).set('Cookie', f.cookie)
    .send({revision: f.item().revision, request_key: id('attempt')}).expect(202)).body;
  expect(() => recheckReviewChange(f.principal, f.scope, f.held.id, {revision: f.item().revision, request_key: id('parallel')})).toThrow('이미 재검증 중');
  await finished(accepted.task_id);
  expect(f.item()).toMatchObject({status: 'open', recheck: {result: {status: 'held', target_id: null}}});
  expect(f.item().recheck.result.verification.claims[0].reasons).toContain('NUMBER_DATE_OR_UNIT_MISMATCH');
  expect(listReviewItems(f.principal, f.scope, {type: 'change', status: 'all'}).items.map((item: any) => item.id)).toEqual([f.held.id]);
  expect(() => getReviewItem(f.principal, f.scope, 'change', f.item().recheck.result.id)).toThrow('검토 항목을 찾을 수 없습니다.');
});

it('keeps task cancellation/retry attached to the original case and refuses to resurrect an obsolete task', async () => {
  const f = await fixture(); f.trust();
  const first = recheckReviewChange(f.principal, f.scope, f.held.id, {revision: f.item().revision, request_key: id('attempt')});
  cancelTask(f.principal, f.scope, first.task_id);
  expect(f.item()).toMatchObject({status: 'open', recheck: {status: 'cancelled'}});
  const key = id('task_retry'), next = retryTask(f.principal, f.scope, first.task_id, key);
  expect(f.item().recheck.task_id).toBe(next.task_id);
  expect(retryTask(f.principal, f.scope, first.task_id, key).task_id).toBe(next.task_id);
  expect(() => retryTask(f.principal, f.scope, first.task_id, id('obsolete'))).toThrow('새 재검증이 있습니다');
  await finished(next.task_id);
  expect(f.item().recheck.result.status, JSON.stringify(f.item().recheck.result.verification)).toBe('applied');
  expect(f.item()).toMatchObject({status: 'resolved', recheck: {result: {status: 'applied'}}});
  expect(getDb().prepare('SELECT count(*) AS n FROM knowledge_change_rechecks WHERE change_id=?').get(f.held.id)?.n).toBe(2);
});

it('forbids remote Agents from making human review decisions and rechecks current account authority before execution', async () => {
  const f = await fixture(); f.trust();
  const remote = createAgentConnection(f.principal, {name: 'Review authorization probe', scopes: ['knowledge:read','knowledge:propose']});
  const url = `/api/v1/review-queue/change/${f.held.id}`;
  await request(app).patch(url).set('Authorization', `Bearer ${remote.access_token}`)
    .send({revision: f.item().revision, status: 'resolved', reason: 'Agent의 검토 상태 직접 변경'}).expect(403);
  await request(app).post(`${url}/recheck`).set('Authorization', `Bearer ${remote.access_token}`)
    .send({revision: f.item().revision, request_key: id('remote')}).expect(403);
  const accepted = recheckReviewChange(f.principal, f.scope, f.held.id, {revision: f.item().revision, request_key: id('attempt')});
  getDb().prepare("UPDATE local_users SET roles_json='[\"employee\"]' WHERE id=?").run(f.principal.principalId);
  await finished(accepted.task_id);
  expect(getDb().prepare('SELECT status FROM tasks WHERE id=?').get(accepted.task_id)?.status).toBe('failed');
  expect(getDb().prepare('SELECT count(*) AS n FROM knowledge_changes WHERE task_id=?').get(accepted.task_id)?.n).toBe(0);
  await request(app).get(url).set('Cookie', f.cookie).expect(404);
});

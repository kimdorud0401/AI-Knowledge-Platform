import { expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from './app.js';
import { getDb } from './db.js';
import { id, nowIso } from './id.js';
import { ingestDocument } from './ingest.js';
import { AuthorizationService } from './authz.js';
import { listReviewItems, reviewItem } from './review-queue.js';
import type { Principal } from '../shared/types.js';

const app = createApp();
function person() {
  const principal: Principal = { tenantId: 'acme', principalId: id('reviewer'), displayName: '검수자', locale: 'ko-KR', clearance: 'confidential',
    roles: ['employee','knowledge-curator'], collectionIds: ['col_product'], projectIds: ['prj_atlas','prj_portable'] };
  return { principal, scope: AuthorizationService.resolveScope(principal), headers: { 'x-principal-id': principal.principalId, 'x-clearance': principal.clearance,
    'x-roles': principal.roles.join(','), 'x-collections': principal.collectionIds.join(','), 'x-projects': principal.projectIds.join(',') } };
}
async function source(owner: ReturnType<typeof person>, suffix = '지침') {
  const title = `${id('review_source')} ${suffix}`;
  const doc = await ingestDocument({ tenantId: 'acme', principalId: owner.principal.principalId, actingPrincipal: owner.principal,
    collectionId: 'col_product', title, filename: 'review.md', mimeType: 'text/markdown', buffer: Buffer.from(`# ${title}\n\n검토 장비의 확인 주기는 7일이다.`) });
  const evidence = getDb().prepare('SELECT id FROM evidence WHERE tenant_id=? AND document_id=?').get('acme', doc.documentId)!;
  return { ...doc, title, evidenceId: String(evidence.id) };
}
function page(evidenceId: string, stale: boolean) {
  const pageId = id('page'), now = nowIso();
  getDb().prepare(`INSERT INTO materialized_pages (id,tenant_id,page_type,slug,title,summary,body_json,evidence_ids_json,generator_version,source_snapshot,stale,status,security_label,created_at,updated_at)
    VALUES (?,'acme','wiki',?,?,'검토 결과','{"sections":["검토 결과"]}',?,'test','test',?,'published','internal',?,?)`)
    .run(pageId, pageId, `검토 ${pageId}`, JSON.stringify([evidenceId]), Number(stale), now, now);
  return pageId;
}

it('subscribes idempotently, displays source names, marks only own visible notifications read and stops new delivery after unsubscribe', async () => {
  const owner = person(), outsider = person(), doc = await source(owner);
  const input = { target_type: 'document', target_id: doc.documentId };
  const created = await request(app).post('/api/v1/subscriptions').set(owner.headers).send(input).expect(201);
  const repeated = await request(app).post('/api/v1/subscriptions').set(owner.headers).send(input).expect(200);
  expect(repeated.body.id).toBe(created.body.id);
  await ingestDocument({ tenantId: 'acme', principalId: owner.principal.principalId, actingPrincipal: owner.principal, documentId: doc.documentId,
    baseVersion: 1, collectionId: 'col_product', title: doc.title, filename: 'review.md', mimeType: 'text/markdown', buffer: Buffer.from(`# ${doc.title}\n\n확인 주기는 8일이다.`) });
  const before = await request(app).get('/api/v1/notifications?limit=1').set(owner.headers).expect(200);
  expect(before.body).toMatchObject({ unread: 1, total: 1, notifications: [{ target_title: doc.title, read_at: null }] });
  const notification = before.body.notifications[0];
  await request(app).patch(`/api/v1/notifications/${notification.id}/read`).set(outsider.headers).send({}).expect(404);
  const first = await request(app).patch(`/api/v1/notifications/${notification.id}/read`).set(owner.headers).send({}).expect(200);
  const second = await request(app).patch(`/api/v1/notifications/${notification.id}/read`).set(owner.headers).send({}).expect(200);
  expect(first.body.read_at).toBe(second.body.read_at);
  expect((await request(app).get('/api/v1/notifications').set(owner.headers).expect(200)).body.unread).toBe(0);
  await request(app).delete(`/api/v1/subscriptions/${created.body.id}`).set(outsider.headers).expect(204);
  expect(getDb().prepare('SELECT id FROM subscriptions WHERE id=?').get(created.body.id)).toBeTruthy();
  await request(app).delete(`/api/v1/subscriptions/${created.body.id}`).set(owner.headers).expect(204);
  await ingestDocument({ tenantId: 'acme', principalId: owner.principal.principalId, actingPrincipal: owner.principal, documentId: doc.documentId,
    baseVersion: 2, collectionId: 'col_product', title: doc.title, filename: 'review.md', mimeType: 'text/markdown', buffer: Buffer.from(`# ${doc.title}\n\n확인 주기는 9일이다.`) });
  expect((await request(app).get('/api/v1/notifications').set(owner.headers).expect(200)).body.total).toBe(1);
});

it('redacts inaccessible subscription titles and notifications but still permits the owner to unsubscribe', async () => {
  const owner = person(), doc = await source(owner);
  const subscription = (await request(app).post('/api/v1/subscriptions').set(owner.headers).send({ target_type: 'document', target_id: doc.documentId }).expect(201)).body;
  getDb().prepare("UPDATE documents SET security_label='restricted' WHERE id=?").run(doc.documentId);
  const listed = await request(app).get('/api/v1/subscriptions').set(owner.headers).expect(200);
  expect(listed.body.subscriptions[0]).toMatchObject({ id: subscription.id, available: false, target_id: null, title: '더 이상 접근할 수 없는 자료' });
  expect(JSON.stringify(listed.body)).not.toContain(doc.title);
  await request(app).post('/api/v1/subscriptions').set(owner.headers).send({ target_type: 'document', target_id: doc.documentId }).expect(404);
  await request(app).delete(`/api/v1/subscriptions/${subscription.id}`).set(owner.headers).expect(204);
});

it('enforces current source permissions in both the review queue and the legacy feedback API', async () => {
  const owner = person(), doc = await source(owner);
  const feedback = (await request(app).post('/api/v1/feedback').set(owner.headers).send({ target_type: 'evidence', target_id: doc.evidenceId, category: 'wrong-evidence', comment: '변경된 장비 기준을 확인해 주세요.' }).expect(201)).body;
  const item = listReviewItems(owner.principal, owner.scope, { type: 'feedback', limit: 100 }).items.find((row: any) => row.id === feedback.id);
  expect(item).toBeTruthy();
  getDb().prepare("UPDATE fragments SET security_label='restricted' WHERE document_id=?").run(doc.documentId);
  expect(listReviewItems(owner.principal, owner.scope, { type: 'feedback', limit: 100 }).items.some((row: any) => row.id === feedback.id)).toBe(false);
  const listed = await request(app).get('/api/v1/feedback').set(owner.headers).expect(200);
  expect(listed.body.feedback.some((row: any) => row.id === feedback.id)).toBe(false);
  await request(app).patch(`/api/v1/feedback/${feedback.id}`).set(owner.headers).send({ status: 'resolved' }).expect(404);
  await request(app).patch(`/api/v1/review-queue/feedback/${feedback.id}`).set(owner.headers).send({ revision: item.revision, status: 'resolved', reason: '원문 변경을 확인했습니다.' }).expect(404);
});

it('preserves private knowledge gaps and records a reason without promoting feedback to a fact', async () => {
  const owner = person(), other = person(), gapId = id('gap');
  getDb().prepare('INSERT INTO knowledge_gaps VALUES (?,?,?,?,?,?,?,?)').run(gapId, 'acme', owner.principal.principalId, '나의 연구 질문', '원문 부족', '[]', 'open', nowIso());
  const item = listReviewItems(owner.principal, owner.scope, { type: 'gap' }).items.find((row: any) => row.id === gapId);
  expect(listReviewItems(other.principal, other.scope, { type: 'gap' }).items.some((row: any) => row.id === gapId)).toBe(false);
  await request(app).patch(`/api/v1/review-queue/gap/${gapId}`).set(other.headers).send({ revision: item.revision, status: 'resolved', reason: '추가 자료에서 확인했습니다.' }).expect(404);
  const reviewed = reviewItem(owner.principal, owner.scope, 'gap', gapId, { revision: item.revision, status: 'resolved', reason: '원문을 추가하고 다시 조사했습니다.' });
  expect(reviewed).toMatchObject({ status: 'resolved', resolution: { reason: '원문을 추가하고 다시 조사했습니다.' } });
  expect(() => reviewItem(owner.principal, owner.scope, 'gap', gapId, { revision: item.revision, status: 'open', reason: '이전 화면에서 보낸 변경입니다.' })).toThrow('변경되었습니다');
  expect(getDb().prepare('SELECT count(*) AS n FROM statements WHERE source_run_id=?').get(gapId)?.n).toBe(0);
});

it('keeps review pagination opaque and bound to its owner and filters', async () => {
  const owner = person(), other = person();
  for (let i = 0; i < 3; i++) getDb().prepare('INSERT INTO knowledge_gaps VALUES (?,?,?,?,?,?,?,?)').run(id('gap'), 'acme', owner.principal.principalId, `질문 ${i}`, '원문 부족', '[]', 'open', nowIso());
  const first = listReviewItems(owner.principal, owner.scope, { type: 'gap', limit: 1 });
  expect(first.items).toHaveLength(1); expect(first.cursor).toBeTruthy();
  expect(first.cursor).not.toContain(first.items[0].id);
  const second = listReviewItems(owner.principal, owner.scope, { type: 'gap', limit: 1, cursor: first.cursor });
  expect(second.items).toHaveLength(1); expect(second.items[0].id).not.toBe(first.items[0].id);
  expect(() => listReviewItems(other.principal, other.scope, { type: 'gap', cursor: first.cursor })).toThrow('조회 범위');
  expect(() => listReviewItems(owner.principal, owner.scope, { type: 'gap', status: 'resolved', cursor: first.cursor })).toThrow('조회 범위');
  await request(app).get('/api/v1/review-queue').query({ type: 'gap', cursor: first.cursor + 'bad' }).set(owner.headers).expect(400);
});

it('requires a current replacement for stale knowledge, preserves history and reopens the review when that replacement becomes stale', async () => {
  const owner = person(), doc = await source(owner), staleId = page(doc.evidenceId, true), replacementId = page(doc.evidenceId, false);
  const item = listReviewItems(owner.principal, owner.scope, { type: 'stale', limit: 100 }).items.find((row: any) => row.id === staleId);
  expect(() => reviewItem(owner.principal, owner.scope, 'stale', staleId, { revision: item.revision, status: 'resolved', reason: '원문과 일치하는지 확인했습니다.' })).toThrow('대체 Wiki');
  const resolved = reviewItem(owner.principal, owner.scope, 'stale', staleId, { revision: item.revision, status: 'resolved', reason: '수정한 지식에서 최신 원문을 확인했습니다.', replacement_id: replacementId });
  expect(resolved).toMatchObject({ status: 'resolved', resolution: { replacement_id: replacementId } });
  expect(getDb().prepare('SELECT stale FROM materialized_pages WHERE id=?').get(staleId)?.stale).toBe(1);
  expect(() => reviewItem(owner.principal, owner.scope, 'stale', staleId, { revision: item.revision, status: 'open', reason: '다른 검토 결과와 충돌하는 변경입니다.' })).toThrow('변경되었습니다');
  getDb().prepare('UPDATE materialized_pages SET stale=1 WHERE id=?').run(replacementId);
  expect(listReviewItems(owner.principal, owner.scope, { type: 'stale', limit: 100 }).items.find((row: any) => row.id === staleId).status).toBe('open');
  expect(getDb().prepare('SELECT count(*) AS n FROM review_resolutions WHERE item_id=?').get(staleId)?.n).toBe(1);
  getDb().prepare("UPDATE documents SET status='deleted' WHERE id=?").run(doc.documentId);
  const deleted = listReviewItems(owner.principal, owner.scope, { type: 'stale', limit: 100 }).items.find((row: any) => row.id === staleId);
  expect(deleted.documents[0]).toMatchObject({ id: doc.documentId, available: false });
});

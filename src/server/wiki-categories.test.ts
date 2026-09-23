import { beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from './app.js';
import { getDb } from './db.js';
import { seedIfEmpty } from './seed.js';
import type { Principal } from '../shared/types.js';

const app = createApp();
const token = crypto.randomUUID().replaceAll('-', '').slice(0, 12);
const curator: Principal = {
  tenantId: 'acme', principalId: `wiki_category_curator_${token}`, displayName: 'Wiki category curator',
  roles: ['employee', 'knowledge-curator'], collectionIds: ['col_product'], projectIds: ['prj_atlas'],
  clearance: 'restricted', locale: 'ko-KR',
};
const reader: Principal = {
  ...curator, principalId: `wiki_category_reader_${token}`, roles: ['employee'],
};
const outsider: Principal = {
  ...reader, principalId: `wiki_category_outsider_${token}`, collectionIds: ['col_security'],
};
function headers(principal: Principal): Record<string, string> {
  return { 'x-tenant-id': principal.tenantId, 'x-principal-id': principal.principalId,
    'x-roles': principal.roles.join(','), 'x-collections': principal.collectionIds.join(','),
    'x-projects': principal.projectIds.join(','), 'x-clearance': principal.clearance };
}

beforeAll(async () => { await seedIfEmpty(); });

describe('Wiki category management and use', () => {
  it('allows platform administrators to manage categories and import categorized Wiki documents', async () => {
    const admin = headers({ ...curator, roles: ['platform-admin'] });
    const category = await request(app).post('/api/v1/wiki-categories').set(admin)
      .set('idempotency-key', `platform-category-${token}`).send({ name: `관리자 분류 ${token}` }).expect(201);
    const imported = await request(app).post('/api/v1/page-management/import-documents').set(admin)
      .field('collection_id', 'col_product').field('category_id', category.body.id)
      .attach('files', Buffer.from(`# 관리자 Wiki ${token}\n\n플랫폼 관리자가 등록한 업무 절차입니다.`), 'platform-admin.md').expect(202);
    expect(imported.body).toMatchObject({ created: 1, failed: 0 });
    await request(app).get('/api/v1/page-management').set(admin).expect(200);
    await request(app).get('/api/v1/relation-management').set(admin).expect(200);
  });

  it('limits category changes to curators and prevents duplicate normalized names', async () => {
    const name = `제품 문서 ${token}`;
    const created = await request(app).post('/api/v1/wiki-categories').set(headers(curator))
      .set('idempotency-key', `category-create-${token}`)
      .send({ name, description: '제품 운영 자료' }).expect(201);
    expect(created.body).toMatchObject({ name, description: '제품 운영 자료' });
    expect(created.body.id).toBeTruthy();
    await request(app).post('/api/v1/wiki-categories').set(headers(curator))
      .set('idempotency-key', `category-duplicate-${token}`)
      .send({ name: `  제품   문서 ${token} ` }).expect(409);
    await request(app).post('/api/v1/wiki-categories').set(headers(reader))
      .set('idempotency-key', `category-forbidden-${token}`)
      .send({ name: `금지된 분류 ${token}` }).expect(403);
    await request(app).get('/api/v1/wiki-categories').set(headers(curator)).expect(200)
      .expect(({ body }) => expect(body.categories).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: created.body.id, page_count: 0 }),
      ])));
  });

  it('assigns uploads, filters Wiki browsing and search, enforces visible-category ACLs, and protects used categories', async () => {
    const category = await request(app).post('/api/v1/wiki-categories').set(headers(curator))
      .set('idempotency-key', `category-upload-${token}`)
      .send({ name: `운영 절차 ${token}`, description: '운영 문서' }).expect(201);
    const marker = `wikiCategoryMarker${token}`;
    const imported = await request(app).post('/api/v1/page-management/import-markdown').set(headers(curator))
      .field('collection_id', 'col_product').field('security_label', 'internal').field('category_id', category.body.id)
      .attach('files', Buffer.from(`# 분류된 Wiki ${token}\n\n${marker} 운영 및 복구 절차입니다.`), `wiki-category-${token}.md`)
      .expect(202);
    expect(imported.body).toMatchObject({ created: 1, failed: 0 });
    const pageId = String(imported.body.results[0].page_id);
    expect((getDb().prepare('SELECT category_id FROM materialized_pages WHERE tenant_id = ? AND id = ?')
      .get(curator.tenantId, pageId) as { category_id: string }).category_id).toBe(category.body.id);
    await request(app).delete(`/api/v1/wiki-categories/${category.body.id}`).set(headers(curator))
      .set('idempotency-key', `category-in-use-${token}`).expect(409);

    getDb().prepare("UPDATE materialized_pages SET status = 'published' WHERE tenant_id = ? AND id = ?")
      .run(curator.tenantId, pageId);
    const categories = await request(app).get('/api/v1/wiki-categories').set(headers(reader)).expect(200);
    expect(categories.body.categories).toContainEqual(expect.objectContaining({ id: category.body.id, page_count: 1 }));
    expect((await request(app).get('/api/v1/wiki-categories').set(headers(outsider)).expect(200)).body.categories)
      .not.toEqual(expect.arrayContaining([expect.objectContaining({ id: category.body.id })]));
    const visiblePages = await request(app).get(`/api/v1/pages?type=wiki&category_id=${category.body.id}`).set(headers(reader)).expect(200);
    expect(visiblePages.body.pages.map((page: { id: string }) => page.id)).toContain(pageId);
    const uncategorized = await request(app).get('/api/v1/pages?type=wiki&category_id=uncategorized').set(headers(reader)).expect(200);
    expect(uncategorized.body.pages.map((page: { id: string }) => page.id)).not.toContain(pageId);
    const search = await request(app).get(`/api/v1/search?q=${marker}&wiki_category_id=${category.body.id}`).set(headers(reader)).expect(200);
    expect(search.body.results.map((item: { id: string; type: string }) => item.type === 'wiki' ? item.id : null)).toContain(pageId);
    await request(app).get(`/api/v1/search?q=${marker}&type=faq&wiki_category_id=${category.body.id}`).set(headers(reader)).expect(400);

    const managed = await request(app).get('/api/v1/page-management').set(headers(curator)).expect(200);
    const page = managed.body.pages.find((item: { id: string }) => item.id === pageId);
    const reassigned = await request(app).patch(`/api/v1/page-management/${pageId}`).set(headers(curator))
      .set('idempotency-key', `reclassify-${token}`).send({
      revision: page.revision, title: page.title, summary: page.summary, sections: page.body.sections,
      evidence_ids: page.evidence_ids, category_id: null,
    });
    expect(reassigned.status, JSON.stringify(reassigned.body)).toBe(200);
    await request(app).patch(`/api/v1/wiki-categories/${category.body.id}`).set(headers(curator))
      .set('idempotency-key', `category-edit-${token}`)
      .send({ name: `운영 관리 ${token}` }).expect(200);
    await request(app).delete(`/api/v1/wiki-categories/${category.body.id}`).set(headers(curator))
      .set('idempotency-key', `category-delete-${token}`).expect(200);
  });
});

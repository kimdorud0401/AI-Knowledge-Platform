import { beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from './app.js';
import { config } from './config.js';
import { getDb } from './db.js';
import { seedIfEmpty } from './seed.js';

const headers = {
  'x-principal-id': 'world-classics-reviewer',
  'x-principal-name': encodeURIComponent('고전 문학 검수자'),
  'x-clearance': 'public',
  'x-collections': 'col_product',
  'x-projects': '',
  'x-roles': 'knowledge-curator',
};

describe('world classics baseline document pack', () => {
  const app = createApp();

  beforeAll(async () => {
    config.seedWorldClassics = true;
    await seedIfEmpty();
  });

  it('publishes 100 source-backed Wiki pages and lists their completed baseline pack', async () => {
    await seedIfEmpty();
    const db = getDb();
    const counts = db.prepare(`SELECT
      (SELECT count(*) FROM documents WHERE tenant_id = ? AND collection_id = ? AND author = 'PAIKP 문헌 편집팀') AS documents,
      (SELECT count(*) FROM materialized_pages WHERE tenant_id = ? AND category_id = ? AND page_type = 'wiki' AND status = 'published') AS pages,
      (SELECT count(*) FROM relations WHERE tenant_id = ? AND type = 'REFERENCES' AND status = 'approved') AS links`)
      .get(config.defaultTenant, 'col_product', config.defaultTenant, 'cat_world_classics', config.defaultTenant) as { documents: number; pages: number; links: number };
    expect(counts).toMatchObject({ documents: 100, pages: 100 });
    expect(counts.links).toBeGreaterThan(0);

    const categories = await request(app).get('/api/v1/wiki-categories').set(headers).expect(200);
    expect(categories.body.categories.some((category: { id: string; name: string }) =>
      category.id === 'cat_world_classics' && category.name === '세계 고전 문학')).toBe(true);

    const packs = await request(app).get('/api/v1/document-packs').set(headers).expect(200);
    const pack = packs.body.packs.find((item: { name: string }) => item.name.includes('세계 고전 문학'));
    expect(pack).toMatchObject({ status: 'completed', total: 100, completed: 100 });
    const details = await request(app).get(`/api/v1/document-packs/${pack.id}`).set(headers).expect(200);
    expect(details.body.items.every((item: { evidence_ids: string[]; page_id: string }) =>
      item.evidence_ids.length > 0 && Boolean(item.page_id))).toBe(true);
  });

  it('returns the seeded works from the regular evidence search route', async () => {
    const result = await request(app).get('/api/v1/search').set(headers)
      .query({ q: '지크프리트 크림힐트 하겐', type: 'fragment', collection: 'col_product' }).expect(200);
    expect(result.body.results.some((item: { title?: string; documentTitle?: string; document_title?: string }) =>
      `${item.title || ''} ${item.documentTitle || item.document_title || ''}`.includes('니벨룽겐'))).toBe(true);
  });
});

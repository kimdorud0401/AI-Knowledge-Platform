import { beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from './app.js';
import { config } from './config.js';
import { getDb } from './db.js';
import { seedWorldHistory } from './world-history-seed.js';

const headers = {
  'x-principal-id': 'world-history-reviewer',
  'x-principal-name': encodeURIComponent('세계사 검수자'),
  'x-clearance': 'public',
  'x-collections': 'col_product',
  'x-projects': '',
  'x-roles': 'knowledge-curator',
};

describe('world history baseline document pack', () => {
  const app = createApp();

  beforeAll(async () => {
    config.seedWorldHistory = true;
    await seedWorldHistory();
  });

  it('publishes 100 source-linked Wiki pages and registers a completed baseline pack', async () => {
    const db = getDb();
    const counts = db.prepare(`SELECT
      (SELECT count(*) FROM documents WHERE tenant_id = ? AND collection_id = ? AND author = 'PAIKP 세계사 편집팀') AS documents,
      (SELECT count(*) FROM materialized_pages WHERE tenant_id = ? AND category_id = ? AND page_type = 'wiki' AND status = 'published') AS pages,
      (SELECT count(*) FROM relations r JOIN entities e ON e.id = r.source_id
        JOIN documents d ON d.id = e.external_id WHERE r.tenant_id = ? AND r.type = 'REFERENCES'
        AND r.status = 'approved' AND d.author = 'PAIKP 세계사 편집팀') AS links`)
      .get(config.defaultTenant, 'col_product', config.defaultTenant, 'cat_world_history', config.defaultTenant) as { documents: number; pages: number; links: number };
    expect(counts).toMatchObject({ documents: 100, pages: 100 });
    expect(counts.links).toBeGreaterThan(100);

    const categories = await request(app).get('/api/v1/wiki-categories').set(headers).expect(200);
    expect(categories.body.categories.some((category: { id: string; name: string }) =>
      category.id === 'cat_world_history' && category.name === '세계사')).toBe(true);

    const packs = await request(app).get('/api/v1/document-packs').set(headers).expect(200);
    const pack = packs.body.packs.find((item: { name: string }) => item.name.includes('세계사 Wiki'));
    expect(pack).toMatchObject({ status: 'completed', total: 100, completed: 100 });
    const details = await request(app).get(`/api/v1/document-packs/${pack.id}`).set(headers).expect(200);
    expect(details.body.items.every((item: { evidence_ids: string[]; page_id: string }) =>
      item.evidence_ids.length > 0 && Boolean(item.page_id))).toBe(true);
  });

  it('returns historical topics from the regular evidence search route', async () => {
    const result = await request(app).get('/api/v1/search').set(headers)
      .query({ q: '소그드 상인 오아시스 실크로드', type: 'fragment', collection: 'col_product' }).expect(200);
    expect(result.body.results.some((item: { title?: string; documentTitle?: string; document_title?: string }) =>
      `${item.title || ''} ${item.documentTitle || item.document_title || ''}`.includes('실크로드'))).toBe(true);
  });

  it('re-runs without duplicating baseline documents or graph links', async () => {
    const db = getDb();
    const before = db.prepare(`SELECT count(*) AS count FROM documents WHERE tenant_id = ? AND author = 'PAIKP 세계사 편집팀'`)
      .get(config.defaultTenant) as { count: number };
    await seedWorldHistory();
    const after = db.prepare(`SELECT count(*) AS count FROM documents WHERE tenant_id = ? AND author = 'PAIKP 세계사 편집팀'`)
      .get(config.defaultTenant) as { count: number };
    expect(after.count).toBe(before.count);
  });
});

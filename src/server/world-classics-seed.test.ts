import { beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from './app.js';
import { config } from './config.js';
import { getDb } from './db.js';
import { seedIfEmpty } from './seed.js';
import { WORLD_CLASSICS_COLLECTION_ID } from './automatic-knowledge.js';
import { seedWorldClassics } from './world-classics-seed.js';
import { ingestDocument } from './ingest.js';

const headers = {
  'x-principal-id': 'world-classics-reviewer',
  'x-principal-name': encodeURIComponent('고전 문학 검수자'),
  'x-clearance': 'public',
  'x-collections': WORLD_CLASSICS_COLLECTION_ID,
  'x-projects': '',
  'x-roles': 'knowledge-curator',
};

describe('world classics baseline document pack', () => {
  const app = createApp();

  beforeAll(async () => {
    config.seedWorldClassics = true;
    await seedIfEmpty();
  }, 60000); // Bulk fixture ingestion can exceed Vitest's 10s hook default on a cold installation.

  it('publishes 100 source-backed Wiki pages and lists their completed baseline pack', async () => {
    await seedIfEmpty();
    const db = getDb();
    const counts = db.prepare(`SELECT
      (SELECT count(*) FROM documents WHERE tenant_id = ? AND collection_id = ? AND author = 'PAIKP 문헌 편집팀') AS documents,
      (SELECT count(*) FROM materialized_pages WHERE tenant_id = ? AND category_id = ? AND page_type = 'wiki' AND status = 'published') AS pages,
      (SELECT count(*) FROM relations WHERE tenant_id = ? AND type = 'REFERENCES' AND status = 'approved') AS links`)
      .get(config.defaultTenant, WORLD_CLASSICS_COLLECTION_ID, config.defaultTenant, 'cat_world_classics', config.defaultTenant) as { documents: number; pages: number; links: number };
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
      .query({ q: '지크프리트 크림힐트 하겐', type: 'fragment', collection: WORLD_CLASSICS_COLLECTION_ID }).expect(200);
    expect(result.body.results.some((item: { title?: string; documentTitle?: string; document_title?: string }) =>
      `${item.title || ''} ${item.documentTitle || item.document_title || ''}`.includes('니벨룽겐'))).toBe(true);
  });

  it('registers literary vocabulary and evidence-backed works, authors and themes', async () => {
    const packs = await request(app).get('/api/v1/ontology/packs?available=true').set(headers).expect(200);
    const pack = packs.body.packs.find((p: { collection_id: string }) => p.collection_id === WORLD_CLASSICS_COLLECTION_ID);
    expect(pack).toMatchObject({ status: 'active', name: '세계 고전 문학 온톨로지', metrics: { documents: 100 } });
    expect(pack.metrics.nodes).toBeGreaterThan(100);
    expect(pack.metrics.edges).toBeGreaterThan(400);
    const works = getDb().prepare("SELECT count(*) AS n FROM entities WHERE tenant_id = ? AND type = 'LiteraryWork' AND status = 'published'")
      .get(config.defaultTenant) as { n: number };
    expect(works.n).toBe(100);
    const authors = getDb().prepare(`SELECT n.name, e.quote FROM relations r JOIN entities n ON n.id = r.target_id
      JOIN evidence e ON e.id = r.evidence_id WHERE r.tenant_id = ? AND r.type = 'WRITTEN_BY' AND r.status = 'approved'`)
      .all(config.defaultTenant) as Array<{ name: string; quote: string }>;
    expect(authors).toHaveLength(100);
    expect(authors.every((a) => a.quote.includes(a.name))).toBe(true);
  });

  it('migrates legacy collection membership without replacing source IDs or fragment indexes', async () => {
    const db = getDb();
    const doc = db.prepare("SELECT id FROM documents WHERE tenant_id = ? AND author = 'PAIKP 문헌 편집팀' LIMIT 1")
      .get(config.defaultTenant) as { id: string };
    db.prepare("UPDATE documents SET collection_id = 'col_product' WHERE id = ?").run(doc.id);
    db.prepare("UPDATE fragments SET collection_id = 'col_product' WHERE document_id = ?").run(doc.id);
    for (const table of ['fragment_fts_morph', 'fragment_fts_ngram']) {
      db.prepare(`UPDATE ${table} SET collection_id = 'col_product' WHERE fragment_id IN
        (SELECT id FROM fragments WHERE document_id = ?)`).run(doc.id);
    }
    await seedWorldClassics();
    expect(db.prepare('SELECT collection_id FROM documents WHERE id = ?').get(doc.id)?.collection_id).toBe(WORLD_CLASSICS_COLLECTION_ID);
    for (const table of ['fragment_fts_morph', 'fragment_fts_ngram']) {
      const collections = db.prepare(`SELECT DISTINCT collection_id FROM ${table} WHERE fragment_id IN
        (SELECT id FROM fragments WHERE document_id = ?)`).all(doc.id);
      expect(collections).toEqual([expect.objectContaining({ collection_id: WORLD_CLASSICS_COLLECTION_ID })]);
    }
  });

  it('retains an unchanged collection record on a subsequent startup', async () => {
    const db = getDb();
    const read = () => db.prepare("SELECT manifest_json,items_json,status,created_at,updated_at FROM document_packs WHERE tenant_id=? AND created_by='system:world-classics'").get(config.defaultTenant);
    const before = read()!;
    expect(JSON.parse(String(before.items_json))).toHaveLength(100);
    await seedWorldClassics();
    expect(read()).toEqual(before);
  });

  it('adds a later uploaded work to the existing classics pack without manually running the seed', async () => {
    const before = (await request(app).get('/api/v1/document-packs').set(headers).expect(200)).body.packs[0];
    const added = await ingestDocument({ tenantId: config.defaultTenant, principalId: 'world-classics-reviewer',
      title: '추가 문학 자료', filename: 'additional-literature.md', mimeType: 'text/markdown',
      buffer: Buffer.from('---\nauthor: "추가 저자"\ngenre: "소설"\n---\n\n# 추가 문학 자료\n\n## 주요 주제\n\n읽기와 성찰'),
      collectionId: WORLD_CLASSICS_COLLECTION_ID, securityLabel: 'public' });
    const after = (await request(app).get('/api/v1/document-packs').set(headers).expect(200)).body.packs[0];
    expect(after).toMatchObject({ id: before.id, automatic: true, total: before.total + 1 });
    expect(after.items.some((item: { document_id: string }) => item.document_id === added.documentId)).toBe(true);
    expect(getDb().prepare(`SELECT count(*) AS n FROM entities n JOIN evidence e ON e.id = n.evidence_id
      WHERE n.tenant_id = ? AND e.document_id = ? AND n.type = 'LiteraryWork' AND n.status = 'published'`)
      .get(config.defaultTenant, added.documentId)?.n).toBe(1);
    await request(app).delete(`/api/v1/documents/${added.documentId}`).set(headers)
      .set('idempotency-key', crypto.randomUUID()).expect(200);
  });
});

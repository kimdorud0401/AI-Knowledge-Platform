import fs from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from './app.js';
import { config } from './config.js';
import { getDb } from './db.js';
import { seedAncientPhilosophy } from './ancient-philosophy-seed.js';
import { ANCIENT_PHILOSOPHY_COLLECTION_ID } from './philosophy-ontology.js';
import { ingestDocument } from './ingest.js';
import { getEffectiveOntology } from './ontology.js';
import { id, nowIso } from './id.js';

const headers = { 'x-principal-id': 'philosophy-reviewer', 'x-clearance': 'public',
  'x-collections': ANCIENT_PHILOSOPHY_COLLECTION_ID, 'x-projects': '', 'x-roles': 'knowledge-curator' };
const app = createApp();
describe('ancient philosophy reference Wiki', () => {
  beforeAll(async () => { await seedAncientPhilosophy(); }, 60000); // Bulk source ingestion can exceed the default 10s hook limit.

  it('publishes 50 sourced and linked Wiki pages with their shared automatic knowledge pack', async () => {
    const db = getDb();
    expect(db.prepare('SELECT count(*) AS n FROM documents WHERE tenant_id=? AND collection_id=?')
      .get(config.defaultTenant, ANCIENT_PHILOSOPHY_COLLECTION_ID)?.n).toBe(50);
    const pages = db.prepare("SELECT body_json,evidence_ids_json FROM materialized_pages WHERE tenant_id=? AND category_id='cat_ancient_philosophy' AND status='published'")
      .all(config.defaultTenant) as Array<{ body_json: string; evidence_ids_json: string }>;
    expect(pages).toHaveLength(50);
    for (const page of pages) {
      expect(JSON.parse(page.evidence_ids_json).length).toBeGreaterThan(0);
      expect(page.body_json).toMatch(/plato\.stanford\.edu|iep\.utm\.edu/);
      expect(page.body_json).toContain('pkp://wiki/');
      expect(page.body_json).not.toMatch(/\]\(\.\//);
    }
    const packs = (await request(app).get('/api/v1/document-packs').set(headers).expect(200)).body.packs;
    expect(packs).toHaveLength(1);
    expect(packs[0]).toMatchObject({ automatic: true, total: 50, completed: 50, collection_id: ANCIENT_PHILOSOPHY_COLLECTION_ID });
    expect(packs[0].items.every((item: { page_id: string }) => Boolean(item.page_id))).toBe(true);
    await request(app).get(`/api/v1/document-packs/${packs[0].id}`).set({ ...headers, 'x-collections': 'col_product' }).expect(404);
  });

  it('registers philosophy definitions and source-backed graph relations without literary misclassification', async () => {
    const db = getDb();
    const pack = db.prepare('SELECT id,state_json FROM ontology_packs WHERE tenant_id=? AND collection_id=?')
      .get(config.defaultTenant, ANCIENT_PHILOSOPHY_COLLECTION_ID) as { id: string; state_json: string };
    const state = JSON.parse(pack.state_json);
    expect(state.classes).toHaveLength(10);
    expect(state.relation_types).toHaveLength(18);
    expect(state.relation_types).toContainEqual(expect.objectContaining({ name: 'INFLUENCED_PHILOSOPHER', domain: ['Philosopher'], range: ['Philosopher'], allow_self: false }));
    expect(getEffectiveOntology(config.defaultTenant, pack.id).classes).toContainEqual(expect.objectContaining({ name: 'PhilosophicalTopic' }));
    const nodes = db.prepare(`SELECT n.type,count(*) AS n FROM entities n JOIN evidence e ON e.id=n.evidence_id
      JOIN documents d ON d.id=e.document_id WHERE d.collection_id=? AND n.status='published' GROUP BY n.type`)
      .all(ANCIENT_PHILOSOPHY_COLLECTION_ID);
    expect(nodes).toContainEqual(expect.objectContaining({ type: 'PhilosophicalTopic', n: 50 }));
    expect(nodes.some((n) => n.type === 'LiteraryWork')).toBe(false);
    const edges = db.prepare(`SELECT n.name,e.quote,r.type FROM relations r JOIN entities n ON n.id=r.target_id
      JOIN evidence e ON e.id=r.evidence_id JOIN documents d ON d.id=e.document_id
      WHERE d.collection_id=? AND r.status='approved' AND r.type LIKE 'DISCUSSES_%'`)
      .all(ANCIENT_PHILOSOPHY_COLLECTION_ID) as Array<{ name: string; quote: string; type: string }>;
    expect(edges.length).toBeGreaterThan(250);
    expect(edges.every((edge) => edge.quote.includes(edge.name))).toBe(true);
    expect(edges).toContainEqual(expect.objectContaining({ name: '맹자', type: 'DISCUSSES_PHILOSOPHER' }));
    expect(edges).toContainEqual(expect.objectContaining({ name: '푸루샤', type: 'DISCUSSES_PHILOSOPHICAL_CONCEPT' }));
  });

  it('keeps document versions and Wiki revisions stable on repeated startup', async () => {
    const db = getDb();
    const counts = () => db.prepare(`SELECT
      (SELECT count(*) FROM document_versions WHERE document_id IN (SELECT id FROM documents WHERE collection_id=?)) AS versions,
      (SELECT count(*) FROM page_revisions WHERE page_id IN (SELECT id FROM materialized_pages WHERE category_id='cat_ancient_philosophy')) AS revisions`)
      .get(ANCIENT_PHILOSOPHY_COLLECTION_ID);
    const before = counts();
    await seedAncientPhilosophy();
    expect(counts()).toEqual(before);
  });

  it('finds Chinese, Greek and Indian material through regular evidence search', async () => {
    for (const [query, title] of [['사단 성선 맹자', '맹자'], ['아타락시아 에피쿠로스', '에피쿠로스'], ['푸루샤 프라크리티 상키야', '상키야']]) {
      const result = await request(app).get('/api/v1/search').set(headers)
        .query({ q: query, type: 'fragment', collection: ANCIENT_PHILOSOPHY_COLLECTION_ID }).expect(200);
      expect(result.body.results.some((r: { documentTitle?: string; title?: string }) => `${r.documentTitle} ${r.title}`.includes(title))).toBe(true);
    }
  });

  it('incorporates later uploads and their metadata changes automatically, then retires deleted material', async () => {
    const packs = () => request(app).get('/api/v1/document-packs').set(headers).expect(200);
    const before = (await packs()).body.packs[0];
    const input = { tenantId: config.defaultTenant, principalId: 'philosophy-reviewer', title: '추가 철학 노트',
      filename: 'additional-philosophy.md', mimeType: 'text/markdown', collectionId: ANCIENT_PHILOSOPHY_COLLECTION_ID, securityLabel: 'public' as const };
    const first = await ingestDocument({ ...input, buffer: Buffer.from('---\ndomain: ancient_philosophy\nphilosophers: ["새 철학자"]\nconcepts: ["첫 개념"]\n---\n\n# 추가 철학 노트\n\n새 철학자와 첫 개념을 논의한다.') });
    expect((await packs()).body.packs[0]).toMatchObject({ id: before.id, total: 51 });
    const updated = { ...input, documentId: first.documentId,
      buffer: Buffer.from('---\ndomain: ancient_philosophy\nphilosophers: ["새 철학자"]\nconcepts: ["수정 개념"]\n---\n\n# 추가 철학 노트\n\n새 철학자와 수정 개념을 논의한다.') };
    await ingestDocument(updated);
    await ingestDocument(updated);
    const concepts = getDb().prepare(`SELECT n.name,r.status FROM relations r JOIN entities n ON n.id=r.target_id
      JOIN evidence e ON e.id=r.evidence_id WHERE e.document_id=? AND r.type='DISCUSSES_PHILOSOPHICAL_CONCEPT'`).all(first.documentId);
    expect(concepts).toContainEqual(expect.objectContaining({ name: '첫 개념', status: 'deprecated' }));
    expect(concepts).toContainEqual(expect.objectContaining({ name: '수정 개념', status: 'approved' }));
    expect((await packs()).body.packs[0].total).toBe(51);
    await request(app).delete(`/api/v1/documents/${first.documentId}`).set(headers).set('idempotency-key', id('del')).expect(200);
    expect((await packs()).body.packs[0].total).toBe(50);
  });

  it('upgrades a generic collection when explicit philosophy metadata arrives', async () => {
    const db = getDb(), tenantId = id('ten'), collectionId = id('col');
    db.prepare('INSERT INTO tenants (id,name,created_at) VALUES (?,?,?)').run(tenantId, '철학 프로필 검증', nowIso());
    db.prepare('INSERT INTO collections (id,tenant_id,name,updated_at) VALUES (?,?,?,?)').run(collectionId, tenantId, '독서', nowIso());
    const input = { tenantId, collectionId, principalId: 'reviewer', title: '독서 노트', filename: 'note.md', mimeType: 'text/markdown', securityLabel: 'public' as const };
    await ingestDocument({ ...input, buffer: Buffer.from('# 독서 노트\n\n일반 개요') });
    await ingestDocument({ ...input, title: '철학 노트', buffer: Buffer.from('---\ndomain: ancient_philosophy\nphilosophers: ["플라톤"]\n---\n\n# 철학 노트\n\n플라톤') });
    const pack = db.prepare('SELECT id FROM ontology_packs WHERE tenant_id=?').get(tenantId) as { id: string };
    expect(getEffectiveOntology(tenantId, pack.id).classes).toContainEqual(expect.objectContaining({ name: 'PhilosophicalTopic' }));
    expect(db.prepare('SELECT count(*) AS n FROM ontology_pack_versions WHERE tenant_id=?').get(tenantId)?.n).toBe(2);
  });

  it('has valid editorial sources and internal references in every bundled document', () => {
    const catalog = JSON.parse(fs.readFileSync(path.join(config.rootDir, 'docs/wiki/ancient-philosophy/catalog.json'), 'utf8'));
    const keys = new Set(catalog.map((entry: { key: string }) => entry.key));
    expect(keys.size).toBe(50);
    for (const entry of catalog) {
      expect(entry.sources.length).toBeGreaterThan(0);
      expect(entry.sources.every((source: string) => /^(sep|iep):[a-z0-9-]+$/.test(source))).toBe(true);
      expect(entry.related.every((key: string) => keys.has(key))).toBe(true);
    }
  });
});

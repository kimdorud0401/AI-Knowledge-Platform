import { beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from './app.js';
import { config } from './config.js';
import { getDb } from './db.js';
import { seedWorldHistory } from './world-history-seed.js';
import { WORLD_HISTORY_ONTOLOGY_ID } from './world-history-ontology.js';

const headers = {
  'x-principal-id': 'world-history-reviewer',
  'x-principal-name': encodeURIComponent('세계사 검수자'),
  'x-clearance': 'public',
  'x-collections': 'col_world_history',
  'x-projects': '',
  'x-roles': 'knowledge-curator',
};

describe('world history collection, ontology, and knowledge pack integration', () => {
  const app = createApp();

  beforeAll(async () => {
    config.seedWorldHistory = true;
    await seedWorldHistory();
  }, 60000); // Bulk fixture ingestion may exceed the default 10s on a busy or cold host.

  it('publishes 100 source-linked Wiki pages and registers a completed collection document pack', async () => {
    const db = getDb();
    const counts = db.prepare(`SELECT
      (SELECT count(*) FROM documents WHERE tenant_id = ? AND collection_id = ? AND author = 'PAIKP 세계사 편집팀') AS documents,
      (SELECT count(*) FROM materialized_pages WHERE tenant_id = ? AND category_id = ? AND page_type = 'wiki' AND status = 'published') AS pages,
      (SELECT count(*) FROM relations r JOIN entities e ON e.id = r.source_id
        JOIN documents d ON d.id = e.external_id WHERE r.tenant_id = ? AND r.type = 'REFERENCES'
        AND r.status = 'approved' AND d.author = 'PAIKP 세계사 편집팀') AS links,
      (SELECT count(*) FROM entities WHERE tenant_id = ? AND type = 'HistoricalTopic') AS topics,
      (SELECT count(*) FROM relations WHERE tenant_id = ? AND type = 'DOCUMENTED_BY' AND extractor_version = 'world-history-curation@1.0.0') AS documented_by,
      (SELECT count(*) FROM relations WHERE tenant_id = ? AND type = 'REFERENCES_TOPIC' AND extractor_version = 'world-history-curation@1.0.0') AS topic_links`)
      .get(config.defaultTenant, 'col_world_history', config.defaultTenant, 'cat_world_history', config.defaultTenant,
        config.defaultTenant, config.defaultTenant, config.defaultTenant) as { documents: number; pages: number; links: number; topics: number; documented_by: number; topic_links: number };
    expect(counts).toMatchObject({ documents: 100, pages: 100 });
    expect(counts.links).toBeGreaterThan(100);
    expect(counts).toMatchObject({ topics: 100, documented_by: 100 });
    expect(counts.topic_links).toBeGreaterThan(100);

    const collections = await request(app).get('/api/v1/collections').set(headers).expect(200);
    expect(collections.body.collections.find((collection: { id: string }) => collection.id === 'col_world_history'))
      .toMatchObject({ name: '세계사', document_count: 100, domain: 'World History' });

    const categories = await request(app).get('/api/v1/wiki-categories').set(headers).expect(200);
    expect(categories.body.categories.some((category: { id: string; name: string }) =>
      category.id === 'cat_world_history' && category.name === '세계사')).toBe(true);

    const packs = await request(app).get('/api/v1/document-packs').set(headers).expect(200);
    const pack = packs.body.packs.find((item: { name: string }) => item.name.includes('세계사 Wiki'));
    expect(pack).toMatchObject({ status: 'completed', total: 100, completed: 100, collection_id: 'col_world_history' });
    const details = await request(app).get(`/api/v1/document-packs/${pack.id}`).set(headers).expect(200);
    expect(details.body.items.every((item: { evidence_ids: string[]; page_id: string }) =>
      item.evidence_ids.length > 0 && Boolean(item.page_id))).toBe(true);
  });

  it('returns historical topics from the regular evidence search route', async () => {
    const result = await request(app).get('/api/v1/search').set(headers)
      .query({ q: '소그드 상인 오아시스 실크로드', type: 'fragment', collection: 'col_world_history' }).expect(200);
    expect(result.body.results.some((item: { title?: string; documentTitle?: string; document_title?: string }) =>
      `${item.title || ''} ${item.documentTitle || item.document_title || ''}`.includes('실크로드'))).toBe(true);

    const entity = await request(app).get('/api/v1/search').set(headers)
      .query({ q: '인류의 기원과 아프리카', type: 'entity', collection: 'col_world_history' }).expect(200);
    expect(entity.body.results.some((item: { title?: string; name?: string }) =>
      `${item.title || ''} ${item.name || ''}`.includes('인류의 기원과 아프리카'))).toBe(true);
  });

  it('preserves an unchanged live collection record and repairs missing membership without new source versions', async () => {
    const db = getDb();
    const read = () => db.prepare("SELECT manifest_json,items_json,status,created_at,updated_at FROM document_packs WHERE tenant_id=? AND created_by='system:world-history'").get(config.defaultTenant);
    const before = read()!;
    expect(JSON.parse(String(before.items_json))).toHaveLength(100);
    await seedWorldHistory();
    expect(read()).toEqual(before);
    const versionsBefore = db.prepare('SELECT count(*) AS n FROM document_versions WHERE tenant_id=?').get(config.defaultTenant)!.n;
    db.prepare("UPDATE document_packs SET items_json='[]' WHERE tenant_id=? AND created_by='system:world-history'").run(config.defaultTenant);
    await seedWorldHistory();
    expect(JSON.parse(String(read()!.items_json))).toHaveLength(100);
    expect(read()!.manifest_json).toBe(before.manifest_json);
    expect(db.prepare('SELECT count(*) AS n FROM document_versions WHERE tenant_id=?').get(config.defaultTenant)!.n).toBe(versionsBefore);
  });

  it('activates the history ontology for collection search and returns its graph vocabulary', async () => {
    const packs = await request(app).get('/api/v1/ontology/packs?available=true').set(headers).expect(200);
    const pack = packs.body.packs.find((item: { id: string }) => item.id === WORLD_HISTORY_ONTOLOGY_ID);
    expect(pack).toMatchObject({ status: 'active', collection_id: 'col_world_history', name: '세계사 온톨로지' });

    const result = await request(app).get('/api/v1/search').set(headers)
      .query({ q: '문명과 역사적 사건', collection: 'col_world_history', type: 'entity' }).expect(200);
    expect(result.body.plan.ontologyMatches).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'class', name: 'Civilization' }),
      expect.objectContaining({ kind: 'class', name: 'HistoricalEvent' }),
    ]));
    expect(result.body.plan.filters.collectionId).toBe('col_world_history');
  });

  it('builds an Agent context pack from the selected history ontology and collection', async () => {
    const response = await request(app).post('/api/v1/context-packs').set(headers)
      .set('idempotency-key', `history-context-${crypto.randomUUID()}`).send({
      objective: '아프리카 인류 진화 근거와 관련 주제를 정리한다.',
      query: '아프리카 인류 진화', ontology_package_id: WORLD_HISTORY_ONTOLOGY_ID, token_budget: 4000,
    }).expect(201);
    expect(response.body.evidence.length).toBeGreaterThan(0);
    expect(response.body.evidence.some((item: { document_title: string }) => item.document_title.includes('인류'))).toBe(true);
    expect(response.body.provenance.query_plan_id).toBeTruthy();
  });

  it('exports the collection as a portable Knowledge Package with corpus and ontology state', async () => {
    const response = await request(app).post('/api/v1/packages/export').set({
      ...headers, 'x-roles': 'admin,knowledge-admin,knowledge-curator', 'x-collections': '*',
      'idempotency-key': `world-history-export-${crypto.randomUUID()}`,
    }).send({ scope_type: 'collection', collection_id: 'col_world_history' }).expect(201);
    const sections = response.body.package.sections;
    expect(response.body.scope).toMatchObject({ type: 'collection', collection_id: 'col_world_history' });
    expect(sections.knowledge.provenance.documents).toHaveLength(100);
    expect(sections.ontology.effective.classes).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'HistoricalTopic' }), expect.objectContaining({ name: 'HistoricalRegion' }),
    ]));
  });

  it('re-runs without duplicating baseline documents or graph links', async () => {
    const db = getDb();
    const before = db.prepare(`SELECT count(*) AS count FROM documents WHERE tenant_id = ? AND author = 'PAIKP 세계사 편집팀'`)
      .get(config.defaultTenant) as { count: number };
    const linksBefore = db.prepare(`SELECT count(*) AS count FROM relations
      WHERE tenant_id = ? AND type = 'REFERENCES_TOPIC' AND extractor_version = 'world-history-curation@1.0.0'`)
      .get(config.defaultTenant) as { count: number };
    await seedWorldHistory();
    const after = db.prepare(`SELECT count(*) AS count FROM documents WHERE tenant_id = ? AND author = 'PAIKP 세계사 편집팀'`)
      .get(config.defaultTenant) as { count: number };
    expect(after.count).toBe(before.count);
    expect(db.prepare('SELECT count(*) AS count FROM entities WHERE tenant_id = ? AND type = ?')
      .get(config.defaultTenant, 'HistoricalTopic')).toMatchObject({ count: 100 });
    expect(db.prepare(`SELECT count(*) AS count FROM relations
      WHERE tenant_id = ? AND type = 'REFERENCES_TOPIC' AND extractor_version = 'world-history-curation@1.0.0'`)
      .get(config.defaultTenant)).toEqual(linksBefore);
    expect(db.prepare('PRAGMA integrity_check').get()).toMatchObject({ integrity_check: 'ok' });
  });

});

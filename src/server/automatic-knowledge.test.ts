import { describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createApp } from './app.js';
import { backfillAutomaticKnowledge, AUTOMATIC_KNOWLEDGE_EXTRACTOR } from './automatic-knowledge.js';
import { getDb } from './db.js';
import { id, nowIso } from './id.js';
import { ingestDocument } from './ingest.js';
import { createOntologyPack, getEffectiveOntology } from './ontology.js';
import type { Principal } from '../shared/types.js';

const app = createApp();
function fixture() {
  const tenantId = id('ten'), collectionId = id('col');
  const db = getDb();
  db.prepare('INSERT INTO tenants (id, name, created_at) VALUES (?, ?, ?)').run(tenantId, '자동 구성 검증', nowIso());
  db.prepare('INSERT INTO collections (id, tenant_id, name, updated_at) VALUES (?, ?, ?, ?)')
    .run(collectionId, tenantId, '자동 구성 자료', nowIso());
  const principal: Principal = { tenantId, principalId: id('usr'), displayName: '검수자', roles: ['knowledge-curator'],
    collectionIds: [collectionId], projectIds: ['project_private'], clearance: 'restricted', locale: 'ko-KR' };
  const headers = { 'x-tenant-id': tenantId, 'x-principal-id': principal.principalId, 'x-roles': 'knowledge-curator',
    'x-collections': collectionId, 'x-projects': 'project_private', 'x-clearance': 'restricted' };
  const input = (text: string) => ({ tenantId, principalId: principal.principalId, title: '자동 구성 문서', filename: 'source.md',
    mimeType: 'text/markdown', buffer: Buffer.from(text), collectionId, securityLabel: 'public' as const });
  return { tenantId, collectionId, headers, principal, input };
}

describe('automatic document knowledge packs and ontology', () => {
  it('bounds reconciliation lookups to document evidence without relying on planner statistics', async () => {
    const f = fixture();
    const document = await ingestDocument(f.input('# 재기동 검증\n\n현재 문서의 연결만 확인합니다.'));
    const db = getDb(), prepare = vi.spyOn(db, 'prepare');
    let queries: string[], packQuery: string | undefined;
    try {
      backfillAutomaticKnowledge(f.tenantId);
      queries = [...new Set(prepare.mock.calls.map(([sql]) => sql)
        .filter(sql => /SELECT [rn]\.id FROM /u.test(sql) && sql.includes('e.document_id = ?')))];
      packQuery = prepare.mock.calls.map(([sql]) => sql).find(sql => sql.includes('SELECT e.document_id, p.id AS page_id'));
    } finally { prepare.mockRestore(); }
    expect(queries!).toHaveLength(2);
    for (const sql of queries!) {
      const relation = sql.includes('r.extractor_version');
      const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(f.tenantId, document.documentId,
        ...(relation ? [AUTOMATIC_KNOWLEDGE_EXTRACTOR] : [])) as Array<{ detail: string }>;
      expect(plan[0].detail).toContain('idx_evidence_document (tenant_id=? AND document_id=?)');
      expect(plan[1].detail).toContain(`${relation ? 'idx_relations_evidence' : 'idx_entities_evidence'} (tenant_id=? AND evidence_id=?)`);
    }
    expect(packQuery).toBeDefined();
    const packPlan = db.prepare(`EXPLAIN QUERY PLAN ${packQuery!}`).all(f.tenantId, f.collectionId) as Array<{ detail: string }>;
    expect(packPlan.find(row => row.detail.startsWith('SEARCH e '))?.detail).toMatch(/\bid=\?/u);
    expect(packPlan.find(row => row.detail.startsWith('SEARCH d '))?.detail).toMatch(/\bid=\?/u);
    const aliases = db.prepare('EXPLAIN QUERY PLAN DELETE FROM entity_aliases WHERE tenant_id = ? AND entity_id = ?')
      .all(f.tenantId, 'any-entity') as Array<{ detail: string }>;
    expect(aliases[0].detail).toContain('idx_entity_aliases_entity (tenant_id=? AND entity_id=?)');
  });

  it('creates collection packs on ordinary upload and updates the same pack on subsequent uploads', async () => {
    const f = fixture();
    for (const text of ['# 설치 안내\n\n설치 순서를 확인합니다.', '# 운영 안내\n\n운영 절차를 확인합니다.']) {
      await request(app).post('/api/v1/documents').set(f.headers).field('collection_id', f.collectionId)
        .field('security_label', 'public').attach('file', Buffer.from(text), { filename: 'guide.md', contentType: 'text/markdown' }).expect(201);
    }
    const packs = (await request(app).get('/api/v1/document-packs').set(f.headers).expect(200)).body.packs;
    expect(packs).toHaveLength(1);
    expect(packs[0]).toMatchObject({ automatic: true, total: 2, completed: 2, collection_id: f.collectionId });
    expect(packs[0].items.every((item: { document_id: string; evidence_ids: string[] }) => item.document_id && item.evidence_ids.length)).toBe(true);
    const ontology = (await request(app).get('/api/v1/ontology/packs').set(f.headers).expect(200)).body.packs;
    expect(ontology).toHaveLength(1);
    expect(ontology[0].metrics).toMatchObject({ documents: 2, edges: 2 });
    await request(app).post(`/api/v1/document-packs/${packs[0].id}/start`).set(f.headers).send({}).expect(202);
    expect(getDb().prepare('SELECT count(*) AS n FROM documents WHERE tenant_id = ?').get(f.tenantId)?.n).toBe(2);
  });

  it('adds literary definitions when later source metadata introduces the profile', async () => {
    const f = fixture();
    await ingestDocument(f.input('# 개요\n\n이 컬렉션은 독서 자료를 담습니다.'));
    const text = '---\ntitle: "새 작품"\nauthor: "새 저자"\ngenre: "서사시"\nperiod: "고대"\ntradition: "그리스"\n---\n\n# 새 작품\n\n## 주요 주제\n\n귀향과 정체성, 지혜와 인내\n\n## 주요 인물·개념\n\n여행자, 안내자';
    const work = await ingestDocument({ ...f.input(text), title: '새 작품' });
    const pack = getDb().prepare('SELECT id, version FROM ontology_packs WHERE tenant_id = ?').get(f.tenantId) as { id: string; version: string };
    expect(pack.version).toBe('1.1.0');
    expect(getEffectiveOntology(f.tenantId, pack.id).classes.some((c) => typeof c !== 'string' && c.name === 'LiteraryWork')).toBe(true);
    const authors = getDb().prepare(`SELECT r.type, n.name, e.quote FROM relations r
      JOIN entities n ON n.tenant_id = r.tenant_id AND n.id = r.target_id
      JOIN evidence e ON e.tenant_id = r.tenant_id AND e.id = r.evidence_id
      WHERE r.tenant_id = ? AND e.document_id = ? AND r.type = 'WRITTEN_BY' AND r.status = 'approved'`)
      .all(f.tenantId, work.documentId) as Array<{ name: string; quote: string }>;
    expect(authors).toHaveLength(1);
    expect(authors[0].name).toBe('새 저자');
    expect(authors[0].quote).toContain('새 저자');
    const before = getDb().prepare('SELECT count(*) AS n FROM relations WHERE tenant_id = ?').get(f.tenantId);
    await ingestDocument({ ...f.input(text), title: '새 작품' });
    backfillAutomaticKnowledge(f.tenantId);
    expect(getDb().prepare('SELECT count(*) AS n FROM relations WHERE tenant_id = ?').get(f.tenantId)).toEqual(before);
    expect(getDb().prepare('SELECT count(*) AS n FROM document_packs WHERE tenant_id = ?').get(f.tenantId)?.n).toBe(1);
    expect(getDb().prepare('SELECT count(*) AS n FROM ontology_pack_versions WHERE tenant_id = ?').get(f.tenantId)?.n).toBe(2);
  });

  it('refreshes current evidence, retires removed metadata and removes deleted documents from their pack', async () => {
    const f = fixture();
    const initial = await ingestDocument(f.input('---\nauthor: "첫 저자"\ngenre: "소설"\n---\n\n# 문학 노트\n\n처음 판본입니다.'));
    const updated = await ingestDocument({ ...f.input('---\nauthor: "새 저자"\ngenre: "소설"\n---\n\n# 문학 노트\n\n수정된 판본입니다.'), documentId: initial.documentId });
    expect(updated.documentId).toBe(initial.documentId);
    const authors = getDb().prepare(`SELECT n.name, r.status, dv.version FROM relations r
      JOIN entities n ON n.id = r.target_id JOIN evidence e ON e.id = r.evidence_id
      JOIN fragments fr ON fr.id = e.fragment_id JOIN document_versions dv ON dv.id = fr.version_id
      WHERE r.tenant_id = ? AND r.type = 'WRITTEN_BY'`).all(f.tenantId);
    expect(authors).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: '첫 저자', status: 'deprecated', version: 1 }),
      expect.objectContaining({ name: '새 저자', status: 'approved', version: 2 }),
    ]));
    const pack = (await request(app).get('/api/v1/document-packs').set(f.headers).expect(200)).body.packs[0];
    expect(pack.total).toBe(1);
    const evidenceVersions = getDb().prepare(`SELECT DISTINCT dv.version FROM json_each(?) j JOIN evidence e ON e.id = j.value
      JOIN fragments fr ON fr.id = e.fragment_id JOIN document_versions dv ON dv.id = fr.version_id`)
      .all(JSON.stringify(pack.items[0].evidence_ids));
    expect(evidenceVersions).toEqual([expect.objectContaining({ version: 2 })]);
    await request(app).delete(`/api/v1/documents/${initial.documentId}`).set(f.headers)
      .set('idempotency-key', id('delete')).expect(200);
    expect((await request(app).get('/api/v1/document-packs').set(f.headers).expect(200)).body.packs).toHaveLength(0);
    expect(getDb().prepare(`SELECT count(*) AS n FROM relations WHERE tenant_id = ? AND extractor_version = ? AND status = 'approved'`)
      .get(f.tenantId, AUTOMATIC_KNOWLEDGE_EXTRACTOR)?.n).toBe(0);
    await request(app).get(`/api/v1/document-packs/${pack.id}`).set(f.headers).expect(404);
  });

  it('filters confidential and project-scoped sources from shared automatic packs', async () => {
    const f = fixture();
    await ingestDocument(f.input('# 공개 문서\n\n공개 안내입니다.'));
    await ingestDocument({ ...f.input('# 비밀 소제목\n\n비밀 내용입니다.'), title: '비밀 문서', securityLabel: 'confidential' });
    await ingestDocument({ ...f.input('# 비공개 프로젝트\n\n프로젝트 전용 내용입니다.'), title: '프로젝트 비밀 문서', projectId: 'project_private' });
    const publicHeaders = { ...f.headers, 'x-clearance': 'public', 'x-projects': '' };
    const result = await request(app).get('/api/v1/document-packs').set(publicHeaders).expect(200);
    expect(result.body.packs[0].total).toBe(1);
    expect(JSON.stringify(result.body)).not.toMatch(/비밀|project_private/);
    const graph = await request(app).get('/api/v1/graph').set(publicHeaders).expect(200);
    expect(JSON.stringify(graph.body)).not.toMatch(/비밀|비공개 프로젝트/);
    await request(app).get(`/api/v1/document-packs/${result.body.packs[0].id}`)
      .set({ ...publicHeaders, 'x-collections': '' }).expect(404);
    expect((await request(app).get('/api/v1/document-packs').set(f.headers).expect(200)).body.packs[0].total).toBe(3);
  });

  it('preserves manually configured and paused ontology packs', async () => {
    const f = fixture();
    await ingestDocument(f.input('# 기본 자료\n\n자동 기본 팩을 만듭니다.'));
    const manual = createOntologyPack(f.tenantId, f.principal,
      { name: '사용자 정의', collection_id: f.collectionId, status: 'active' }, id('cor'));
    await ingestDocument(f.input('# 다음 자료\n\n기존 수동 어휘를 유지합니다.'));
    expect(getDb().prepare('SELECT state_json FROM ontology_packs WHERE id = ?').get(String(manual.id))?.state_json)
      .toBe(JSON.stringify({ classes: [], properties: [], relation_types: [], constraints: [], tool_aliases: {} }));
    getDb().prepare("UPDATE ontology_packs SET status = 'paused' WHERE tenant_id = ?").run(f.tenantId);
    await ingestDocument(f.input('# 중단 후 자료\n\n팩을 자동으로 다시 활성화하지 않습니다.'));
    expect(getDb().prepare('SELECT count(*) AS n FROM ontology_packs WHERE tenant_id = ?').get(f.tenantId)?.n).toBe(2);
    expect(getDb().prepare("SELECT count(*) AS n FROM ontology_packs WHERE tenant_id = ? AND status = 'active'").get(f.tenantId)?.n).toBe(0);
    expect((await request(app).get('/api/v1/document-packs').set(f.headers).expect(200)).body.packs[0].total).toBe(3);
  });

  it('retires metadata graphs on ontology pause and restores them on activation without re-uploading', async () => {
    const f = fixture();
    const doc = await ingestDocument(f.input('# 운영 항목\n\n근거가 있는 문서입니다.'));
    const db = getDb();
    const pack = db.prepare('SELECT id FROM ontology_packs WHERE tenant_id = ?').get(f.tenantId) as { id: string };
    const relations = () => db.prepare('SELECT id,status,superseded FROM relations WHERE tenant_id = ? AND extractor_version = ?')
      .all(f.tenantId, AUTOMATIC_KNOWLEDGE_EXTRACTOR);
    const before = relations();
    expect(before).toHaveLength(1);
    await request(app).patch(`/api/v1/ontology/packs/${pack.id}`).set(f.headers)
      .set('idempotency-key', id('pause')).send({ status: 'paused' }).expect(200);
    expect(relations()).toEqual([expect.objectContaining({ status: 'deprecated', superseded: 1 })]);
    expect(db.prepare("SELECT count(*) AS n FROM entities WHERE tenant_id = ? AND type = 'DocumentSection' AND status = 'published'")
      .get(f.tenantId)?.n).toBe(0);
    await ingestDocument({ ...f.input('# 운영 항목\n\n중지 상태에서 원문을 갱신합니다.'), documentId: doc.documentId });
    expect(db.prepare(`SELECT dv.version FROM entities n JOIN evidence e ON e.id = n.evidence_id
      JOIN fragments f ON f.id = e.fragment_id JOIN document_versions dv ON dv.id = f.version_id
      WHERE n.tenant_id = ? AND n.type = 'Document' AND n.external_id = ?`)
      .get(f.tenantId, doc.documentId)?.version).toBe(2);
    await request(app).patch(`/api/v1/ontology/packs/${pack.id}`).set(f.headers)
      .set('idempotency-key', id('activate')).send({ status: 'active' }).expect(200);
    expect(relations()).toEqual(before);
  });

  it('removes automatic metadata relations immediately when a manual ontology replaces them', async () => {
    const f = fixture();
    await ingestDocument(f.input('# 기본 항목\n\n문서 원문입니다.'));
    await request(app).post('/api/v1/ontology/packs').set(f.headers).set('idempotency-key', id('manual'))
      .send({ name: '수동 관리', collection_id: f.collectionId, status: 'active' }).expect(201);
    expect(getDb().prepare('SELECT count(*) AS n FROM relations WHERE tenant_id = ? AND extractor_version = ? AND status = ?')
      .get(f.tenantId, AUTOMATIC_KNOWLEDGE_EXTRACTOR, 'approved')?.n).toBe(0);
  });

  it('hides linked Wiki pages with inaccessible sources and uses the visible count in pack names', async () => {
    const f = fixture();
    const publicDoc = await ingestDocument(f.input('# 공개 자료\n\n공개 원문입니다.'));
    const confidentialDoc = await ingestDocument({ ...f.input('# 비공개 자료\n\n내부 참고 원문입니다.'), securityLabel: 'confidential' });
    const db = getDb();
    const evidenceIds = [publicDoc.documentId, confidentialDoc.documentId].map((docId) => String(db.prepare(
      'SELECT id FROM evidence WHERE tenant_id = ? AND document_id = ? ORDER BY created_at,id LIMIT 1').get(f.tenantId, docId)?.id));
    const page = await request(app).post('/api/v1/page-management').set(f.headers).set('idempotency-key', id('page'))
      .send({ title: '보호된 해설', summary: '서로 다른 보안 등급의 원문을 함께 설명합니다.',
        sections: ['공개·비공개 원문을 연결한 해설'], evidence_ids: evidenceIds }).expect(201);
    db.prepare("UPDATE document_packs SET name = '공유 자료 (2편)' WHERE tenant_id = ?").run(f.tenantId);
    const publicPack = (await request(app).get('/api/v1/document-packs').set({ ...f.headers, 'x-clearance': 'public' }).expect(200)).body.packs[0];
    expect(publicPack).toMatchObject({ name: '공유 자료 (1편)', total: 1 });
    expect(publicPack.items[0]).not.toHaveProperty('page_id');
    const fullPack = (await request(app).get('/api/v1/document-packs').set(f.headers).expect(200)).body.packs[0];
    expect(fullPack.items.every((item: { page_id: string }) => item.page_id === page.body.id)).toBe(true);
  });

  it('returns each fragment once even when metadata creates several evidence anchors', async () => {
    const f = fixture();
    await ingestDocument(f.input('---\nkeywords: ["중복검증어", "검색검증어"]\n---\n\n# 중복검증어\n\n검색검증어를 확인합니다.'));
    const result = await request(app).get('/api/v1/search').set(f.headers)
      .query({ q: '중복검증어 검색검증어', type: 'fragment', collection: f.collectionId }).expect(200);
    const ids = result.body.results.map((item: { id: string }) => item.id);
    expect(ids.length).toBeGreaterThan(0);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

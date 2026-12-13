import { readFileSync } from 'node:fs';
import request from 'supertest';
import { expect, it, onTestFinished } from 'vitest';
import { createApp } from '../src/server/app.js';
import { seedBundledWiki } from '../src/server/bundled-wiki-seed.js';
import { getDb } from '../src/server/db.js';
import { validateDocumentPack } from '../src/server/document-packs.js';
import { id, nowIso } from '../src/server/id.js';
import { ingestDocument } from '../src/server/ingest.js';
import { activeOntologyPackForCollection, applyOntologyPackImport } from '../src/server/ontology.js';
import { backfillAutomaticKnowledge } from '../src/server/automatic-knowledge.js';
import type { GraphEdge, GraphNode } from '../src/shared/types.js';

const app = createApp();

function fixture(pack: string, key: string) {
  const manifest = validateDocumentPack(JSON.parse(readFileSync(`packs/${pack}/document-pack.json`, 'utf8')));
  const source = manifest.documents.find(doc => doc.key === key)!;
  const tenantId = id('tenant'), principalId = id('user'), collectionId = manifest.collection_id;
  getDb().prepare('INSERT INTO tenants(id,name,created_at) VALUES(?,?,?)').run(tenantId, tenantId, nowIso());
  onTestFinished(() => { getDb().prepare('DELETE FROM collections WHERE tenant_id = ?').run(tenantId); });
  const input = { tenantId, principalId, collectionId, title: source.title, filename: `${key}.md`, mimeType: 'text/markdown',
    buffer: Buffer.from(source.markdown!), projectId: 'project_science', securityLabel: 'confidential' as const };
  const headers = { 'x-tenant-id': tenantId, 'x-principal-id': principalId, 'x-collections': collectionId,
    'x-projects': 'project_science', 'x-clearance': 'confidential', 'x-roles': 'knowledge-curator' };
  const graph = async (scope = headers) => (await request(app).get('/api/v1/graph').set(scope).expect(200)).body as {
    edges: GraphEdge[]; nodes: GraphNode[];
  };
  return { input, headers, graph };
}

it('grounds the semiconductor pack film in the exact sentence describing epitaxial growth', async () => {
  const f = fixture('semiconductor-8-processes', '05-deposition-and-epitaxy');
  const doc = await ingestDocument(f.input);
  const { edges, nodes } = await f.graph();
  const film = edges.filter(edge => edge.type === 'FORMS_FILM');
  expect(film).toHaveLength(1);
  const [edge] = film;
  expect(edge.status).toBe('approved');
  expect(nodes.find(node => node.id === edge.source)).toMatchObject({ type: 'Process', label: '에피택셜 성장' });
  expect(nodes.find(node => node.id === edge.target)).toMatchObject({ type: 'ThinFilm', label: '단결정층' });
  const evidence = await request(app).get(`/api/v1/evidence/${edge.evidenceId}`).set(f.headers).expect(200);
  expect(evidence.body).toMatchObject({ document_id: doc.documentId, security_label: 'confidential',
    quote: '에피택셜 성장에서는 기판의 결정 배열을 따라 단결정층을 성장시킨다.' });
});

it('uses the climate pack concept nodes for a narrower-to-broader relation', async () => {
  const f = fixture('climate-energy', 'renewables');
  const doc = await ingestDocument(f.input);
  const { edges, nodes } = await f.graph();
  const hierarchy = edges.filter(edge => edge.type === 'NARROWER_THAN_CONCEPT');
  expect(hierarchy).toHaveLength(1);
  const [edge] = hierarchy;
  expect(edge.status).toBe('approved');
  expect(nodes.find(node => node.id === edge.source)).toMatchObject({ type: 'ClimateEnergyConcept', label: '재생에너지' });
  expect(nodes.find(node => node.id === edge.target)).toMatchObject({ type: 'ClimateEnergyConcept', label: '에너지원' });
  const concepts = edges.filter(edge => edge.type === 'DISCUSSES_REFERENCE_CONCEPT').map(edge => edge.target);
  expect(concepts).toEqual(expect.arrayContaining([edge.source, edge.target]));
  const evidence = await request(app).get(`/api/v1/evidence/${edge.evidenceId}`).set(f.headers).expect(200);
  expect(evidence.body).toMatchObject({ document_id: doc.documentId,
    quote: '재생에너지는 자연 과정에서 보충되는 에너지원이며 종류마다 특성과 한계가 다르다.' });
});

it('recognizes the same text with tenant links in a fresh climate Wiki installation', async () => {
  await seedBundledWiki({ key: 'climate-energy', collectionId: 'col_climate_energy', collectionName: '기후·에너지',
    categoryId: 'cat_climate_energy', description: '기후·에너지', domain: '기후·에너지', author: '편집자' });
  const headers = { 'x-collections': 'col_climate_energy' };
  const result = await request(app).get('/api/v1/entities').query({ type: 'ClimateEnergyConcept' }).set(headers).expect(200);
  for (const [name, type, target, quote] of [
    ['재생에너지', 'NARROWER_THAN_CONCEPT', '에너지원', '재생에너지는 자연 과정에서 보충되는 에너지원이며 종류마다 특성과 한계가 다르다.'],
    ['날씨', 'CONTRASTS_WITH_CONCEPT', '기후', '날씨는 짧은 기간의 대기 상태, 기후는 장기간의 통계적 특성과 변동을 뜻한다.'],
  ]) {
    const source = result.body.entities.find((concept: { name: string }) => concept.name === name);
    expect(source).toBeDefined();
    const graph = (await request(app).get('/api/v1/graph').query({ root: source.id, relation_types: type })
      .set(headers).expect(200)).body;
    expect(graph.edges).toMatchObject([{ type, source: source.id, status: 'approved' }]);
    expect(graph.nodes.find((node: GraphNode) => node.id === graph.edges[0].target)?.label).toBe(target);
    const evidence = await request(app).get(`/api/v1/evidence/${graph.edges[0].evidenceId}`).set(headers).expect(200);
    expect(evidence.body.quote).toBe(quote);
  }
});

it('withdraws both endpoints and the edge if an active pack rejects their direction', async () => {
  const f = fixture('semiconductor-8-processes', '05-deposition-and-epitaxy');
  const { tenantId, principalId, collectionId } = f.input;
  await ingestDocument(f.input);
  const before = (await f.graph()).edges.find(edge => edge.type === 'FORMS_FILM')!;
  const pack = activeOntologyPackForCollection(tenantId, collectionId)!;
  applyOntologyPackImport(tenantId, principalId, pack, collectionId, {
    relation_types: [{ name: 'FORMS_FILM', label: '제한된 관계', domain: ['ThinFilm'], range: ['Process'] }],
  }, true);
  backfillAutomaticKnowledge(tenantId);
  const after = await f.graph();
  expect(after.edges.some(edge => edge.type === 'FORMS_FILM')).toBe(false);
  expect(after.nodes.filter(node => node.id === before.source || node.id === before.target)).toEqual([]);
  applyOntologyPackImport(tenantId, principalId, pack, collectionId, {
    relation_types: [{ name: 'FORMS_FILM', label: '근거 필수', domain: ['Process'], range: ['ThinFilm'], required: ['evidence_id'] }],
  }, true);
  backfillAutomaticKnowledge(tenantId);
  expect((await f.graph()).edges.find(edge => edge.id === before.id)).toMatchObject({ evidenceId: before.evidenceId });
});

it('keeps the BEOL edge scoped, refreshes its evidence and retires it when surrounding text changes', async () => {
  const f = fixture('semiconductor-8-processes', '11-process-integration');
  const doc = await ingestDocument(f.input);
  const wiring = async () => (await f.graph()).edges.filter(edge => edge.type === 'CREATES_INTERCONNECT');
  const [edge] = await wiring();
  expect(edge).toMatchObject({ status: 'approved' });
  const { nodes } = await f.graph();
  expect(nodes.find(node => node.id === edge.source)).toMatchObject({ type: 'Process', label: 'BEOL' });
  expect(nodes.find(node => node.id === edge.target)).toMatchObject({ type: 'InterconnectLevel', label: '다층 신호·전력 배선' });
  const evidence = await request(app).get(`/api/v1/evidence/${edge.evidenceId}`).set(f.headers).expect(200);
  expect(evidence.body.quote).toBe('MOL은 콘택과 로컬 인터커넥트를 만들고, BEOL은 다층 신호·전력 배선을 형성한다.');
  for (const denied of [{ 'x-projects': 'other' }, { 'x-clearance': 'public' }, { 'x-collections': 'other' }]) {
    const headers = { ...f.headers, ...denied };
    expect((await f.graph(headers)).edges).toEqual([]);
    await request(app).get(`/api/v1/evidence/${edge.evidenceId}`).set(headers).expect(404);
  }
  await ingestDocument(f.input);
  expect(await wiring()).toEqual([edge]);
  const replace = (buffer: Buffer) => ingestDocument({ ...f.input, documentId: doc.documentId, buffer });
  await replace(Buffer.from(f.input.buffer + '\n\n위 설명은 잘못된 예시다.'));
  expect(await wiring()).toEqual([]);
  await replace(f.input.buffer);
  const restored = await wiring();
  expect(restored).toMatchObject([{ id: edge.id, status: 'approved' }]);
  expect(restored[0].evidenceId).not.toBe(edge.evidenceId);
  await request(app).delete(`/api/v1/documents/${doc.documentId}`).set(f.headers).set('idempotency-key', id('delete')).expect(200);
  expect(await wiring()).toEqual([]);
});

it('requires the declared collection, title and active pack even with a matching quote', async () => {
  const f = fixture('semiconductor-8-processes', '05-deposition-and-epitaxy');
  const { tenantId, principalId, collectionId } = f.input;
  const other = id('collection');
  const state = JSON.parse(readFileSync('packs/semiconductor-8-processes/ontology-pack.json', 'utf8')).state;
  applyOntologyPackImport(tenantId, principalId, id('pack'), other, state, true);
  await ingestDocument({ ...f.input, collectionId: other });
  const elsewhere = await f.graph({ ...f.headers, 'x-collections': other });
  expect(elsewhere.edges.some(edge => edge.type === 'FORMS_FILM')).toBe(false);
  const doc = await ingestDocument({ ...f.input, title: '잘못된 주장 사례', buffer: Buffer.from(f.input.buffer + '\n') });
  const films = async () => (await f.graph()).edges.filter(edge => edge.type === 'FORMS_FILM');
  expect(await films()).toEqual([]);
  await ingestDocument({ ...f.input, documentId: doc.documentId, buffer: Buffer.from(f.input.buffer + '\n') });
  expect(await films()).toHaveLength(1);
  const pack = activeOntologyPackForCollection(tenantId, collectionId)!;
  const transition = (status: string) => request(app).patch(`/api/v1/ontology/packs/${pack}`)
    .set(f.headers).set('idempotency-key', id('change')).send({ status }).expect(200);
  await transition('paused');
  expect(await films()).toEqual([]);
  await transition('active');
  expect(await films()).toHaveLength(1);
});

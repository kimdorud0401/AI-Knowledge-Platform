import request from 'supertest';
import { expect, it } from 'vitest';
import { createApp } from './app.js';
import { getDb } from './db.js';
import { id, nowIso } from './id.js';
import { ingestDocument } from './ingest.js';
import { applyOntologyPackImport } from './ontology.js';

const app = createApp();
const relations = '/api/v1/relation-management';
async function fixture() {
  const tenantId = id('tenant'), collectionId = id('collection');
  const headers = { 'x-tenant-id': tenantId, 'x-principal-id': 'curator', 'x-roles': 'employee,knowledge-curator',
    'x-collections': collectionId, 'x-clearance': 'internal' };
  applyOntologyPackImport(tenantId, 'curator', id('pack'), collectionId, {
    classes: [{ name: 'Machine', label: 'Server' }, { name: 'Storage', label: 'Storage' }],
    relation_types: [{ name: 'USES', label: 'uses', domain: 'Machine', range: 'Storage' }],
  }, true);
  await ingestDocument({ tenantId, principalId: 'curator', collectionId, title: 'Inventory',
    filename: 'inventory.md', mimeType: 'text/markdown', buffer: Buffer.from('Server uses Storage.\nServer A uses Storage X.') });
  const review = async () => (await request(app).get(relations).set(headers).expect(200)).body;
  const before = await review();
  const entity = (name: string) => before.entities.find((row: { name: string }) => row.name === name);
  const server = entity('Server'), mention = entity('Server A'), storage = entity('Storage X');
  const merge = (canonical_id: string, duplicate_id: string) => request(app).post('/api/v1/entities/merge')
    .set(headers).set('idempotency-key', crypto.randomUUID()).send({ canonical_id, duplicate_id });
  const body = { source_id: mention.id, target_id: storage.id, evidence_id: mention.evidence_id, type: 'USES', label: 'uses' };
  const create = (value: object) => request(app).post(relations).set(headers).set('idempotency-key', crypto.randomUUID()).send(value);
  const graph = async () => (await request(app).get('/api/v1/graph').set(headers).expect(200)).body;
  return { tenantId, headers, review, before, server, mention, storage, merge, body, create, graph, entity };
}

it('keeps document mentions separate from concepts and preserves their candidate endpoints', async () => {
  const { before, review, merge, server, mention, storage } = await fixture();
  await merge(server.id, mention.id).set('x-roles', 'employee').expect(403);
  await merge(server.id, mention.id).set('x-collections', id('other')).expect(404);
  await merge(server.id, mention.id).expect(422);
  await merge(mention.id, server.id).expect(422);
  await merge(mention.id, storage.id).expect(422);
  expect(await review()).toEqual(before);
});

it('rejects manual approval of unresolved mentions and unsupported automatic concepts', async () => {
  const { body, create, graph, server, entity } = await fixture();
  await create({ ...body, status: 'approved' }).expect(422);
  await create({ ...body, status: 'approved', source_id: server.id, target_id: entity('Storage').id }).expect(422);
  expect((await graph()).edges).toEqual([]);
});

it('allows a manual mention candidate to be reviewed and retired, while blocking approval', async () => {
  const { body, create, review, headers } = await fixture();
  const created = await create({ ...body, status: 'candidate' }).expect(201);
  const read = async () => (await review()).relations.find((row: { id: string }) => row.id === created.body.id);
  const candidate = await read();
  const edit = (status: string) => request(app).patch(relations + '/' + created.body.id).set(headers)
    .set('idempotency-key', crypto.randomUUID()).send({ revision: candidate.revision, status });
  await edit('approved').expect(422);
  expect(await read()).toEqual(candidate);
  await edit('deprecated').expect(200);
  expect((await read()).status).toBe('deprecated');
});

it('keeps previously approved manual links to mentions reviewable but out of the graph', async () => {
  const { tenantId, body, review, graph } = await fixture();
  const key = id('relation');
  getDb().prepare(`INSERT INTO relations
    (id,tenant_id,source_id,target_id,type,label,confidence,status,extractor_version,evidence_id,created_at)
    VALUES(?,?,?,?,'USES','uses',1,'approved','manual@1.2',?,?)`)
    .run(key, tenantId, body.source_id, body.target_id, body.evidence_id, nowIso());
  expect((await review()).relations).toContainEqual(expect.objectContaining({ id: key, status: 'approved' }));
  expect((await graph()).edges).toEqual([]);
});

it('retains ordinary entity merges and manual approval of visible endpoints', async () => {
  const { tenantId, merge, body, create, graph } = await fixture();
  const entity = (type: string) => {
    const key = id('entity');
    getDb().prepare('INSERT INTO entities(id,tenant_id,type,name,created_at,updated_at) VALUES(?,?,?,?,?,?)')
      .run(key, tenantId, type, key, nowIso(), nowIso());
    return key;
  };
  const source = entity('Machine'), duplicate = entity('Machine'), target = entity('Storage');
  expect((await merge(source, duplicate).expect(200)).body.aliases).toContain(duplicate);
  const created = await create({ ...body, source_id: source, target_id: target, status: 'approved' }).expect(201);
  expect((await graph()).edges).toContainEqual(expect.objectContaining({ id: created.body.id }));
});

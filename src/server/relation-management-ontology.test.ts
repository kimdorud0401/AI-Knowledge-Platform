import request from 'supertest';
import { expect, it } from 'vitest';
import { createApp } from './app.js';
import { getDb } from './db.js';
import { id, nowIso } from './id.js';
import { ingestDocument } from './ingest.js';
import { applyOntologyPackImport, updateOntologyPack } from './ontology.js';

const app = createApp();
const url = '/api/v1/relation-management';
const type = 'NARROWER_THAN_CONCEPT';

async function fixture() {
  const tenantId = id('tenant'), collectionId = id('collection'), other = id('collection'), pack = id('pack');
  const headers = { 'x-tenant-id': tenantId, 'x-principal-id': 'curator', 'x-roles': 'employee,knowledge-curator',
    'x-collections': [collectionId, other].join(','), 'x-clearance': 'internal' };
  applyOntologyPackImport(tenantId, 'curator', pack, collectionId, {
    classes: [{ name: 'Concept' }],
    relation_types: [
      { name: type, domain: 'Concept', range: 'Concept' },
      { name: 'USES', domain: 'System', range: 'System' },
    ],
  }, true);
  const evidence = async (collectionId: string) => {
    const source = await ingestDocument({ tenantId, principalId: 'curator', collectionId, title: collectionId,
      filename: 'source.md', mimeType: 'text/markdown', buffer: Buffer.from('Taxonomy notes ' + collectionId) });
    return String(getDb().prepare('SELECT id FROM evidence WHERE document_id=?').get(source.documentId)!.id);
  };
  const entity = (kind: string) => {
    const key = id('entity');
    getDb().prepare(`INSERT INTO entities(id,tenant_id,type,name,status,security_label,created_at,updated_at)
      VALUES(?,?,?,?,'approved','internal',?,?)`).run(key, tenantId, kind, key, nowIso(), nowIso());
    return key;
  };
  const body = { source_id: entity('Concept'), target_id: entity('Concept'), type, label: 'Narrower',
    evidence_id: await evidence(collectionId), status: 'candidate' };
  const create = (value: object) => request(app).post(url).set(headers).set('idempotency-key', crypto.randomUUID()).send(value);
  const edit = (key: string, value: object) => request(app).patch(`${url}/${key}`).set(headers).set('idempotency-key', crypto.randomUUID()).send(value);
  const read = async (key: string) => {
    const result = await request(app).get(url).set(headers).expect(200);
    return result.body.relations.find((row: { id: string }) => row.id === key);
  };
  return { headers, body, create, edit, read, pack, other, evidence, entity };
}

it('creates and edits a relation declared only by the active pack of its evidence', async () => {
  const { body, create, edit, read } = await fixture();
  const created = await create(body).expect(201);
  const row = await read(created.body.id);
  expect(row).toMatchObject(body);
  await edit(row.id, { revision: row.revision, label: 'Narrower concept' }).expect(200);
  expect(await read(row.id)).toMatchObject({ ...body, label: 'Narrower concept' });
});

it('revalidates the edited evidence, ignoring any caller-supplied pack and retaining the last valid revision', async () => {
  const { body, create, edit, read, evidence, other, pack, entity } = await fixture();
  const otherEvidence = await evidence(other);
  const created = await create({ ...body, type: 'USES', evidence_id: otherEvidence }).expect(201);
  const row = await read(created.body.id);
  await edit(row.id, { ...row, type, evidence_id: body.evidence_id }).expect(200);
  const updated = await read(row.id);
  expect(updated).toMatchObject(body);
  await edit(row.id, { ...updated, evidence_id: otherEvidence, package_id: pack }).expect(422);
  await edit(row.id, { ...updated, target_id: entity('Person') }).expect(422);
  await edit(row.id, row).expect(409);
  expect(await read(row.id)).toEqual(updated);
});

it('offers only effective relation names for visible evidence to authorized editors', async () => {
  const { body, headers, create, other, evidence } = await fixture();
  const list = (evidenceId?: string) => request(app).get(`${url}/types`).set(headers).query({ evidence_id: evidenceId });
  const types = await list(body.evidence_id).expect(200);
  expect(types.body.relation_types).toEqual(expect.arrayContaining([type, 'USES']));
  expect((await list(await evidence(other)).expect(200)).body.relation_types).not.toContain(type);
  expect((await list().expect(200)).body.relation_types).not.toContain(type);
  await list(body.evidence_id).set('x-roles', 'employee').expect(403);
  await create(body).set('x-roles', 'employee').expect(403);
  await list(body.evidence_id).set('x-collections', other).expect(404);
  await list(body.evidence_id).set('x-tenant-id', id('tenant')).expect(404);
  await create(body).set('x-collections', other).expect(422);
});

it('applies stricter pack rules to core types only while the pack is active', async () => {
  const { body, create, headers, pack } = await fixture();
  const core = { ...body, type: 'USES' };
  await create(core).expect(422);
  updateOntologyPack(headers['x-tenant-id'], pack, { status: 'paused' }, 'curator', id('request'));
  await create(core).expect(201);
  await create(body).expect(422);
});

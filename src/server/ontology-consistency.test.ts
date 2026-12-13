import request from 'supertest';
import { expect, it } from 'vitest';
import { createApp } from './app.js';
import { getDb } from './db.js';
import { id, nowIso } from './id.js';
import { ingestDocument } from './ingest.js';
import { applyOntologyPackImport, CORE_ONTOLOGY_VERSION } from './ontology.js';

const app = createApp();
const url = '/api/v1/ontology/consistency';

async function fixture(relation_types: object[]) {
  const tenant = id('tenant'), pack = id('pack'), collection = id('collection'), db = getDb();
  const headers = { 'x-tenant-id': tenant, 'x-roles': 'knowledge-curator', 'x-principal-id': 'reviewer',
    'x-collections': collection, 'x-clearance': 'internal' };
  applyOntologyPackImport(tenant, 'reviewer', pack, collection, { relation_types }, true);
  const source = async (collectionId: string) => {
    const doc = await ingestDocument({ tenantId: tenant, principalId: 'reviewer', collectionId,
      title: collectionId, filename: 'facts.md', mimeType: 'text/markdown', buffer: Buffer.from('System records for ' + collectionId) });
    return String(db.prepare('SELECT id FROM evidence WHERE document_id=?').get(doc.documentId)!.id);
  };
  const evidence = await source(collection);
  function entity(anchor = evidence, label = 'internal') {
    const key = id('entity');
    db.prepare(`INSERT INTO entities(id,tenant_id,name,type,evidence_id,security_label,created_at,updated_at)
      VALUES(?,?,?,'System',?,?,?,?)`).run(key, tenant, key, anchor, label, nowIso(), nowIso());
    return key;
  }
  const root = entity(), target = entity();
  function edge(from: string, to: string, type: string, anchor: string | null = evidence) {
    const key = id('edge');
    db.prepare(`INSERT INTO relations(id,tenant_id,source_id,target_id,type,label,confidence,status,extractor_version,evidence_id,created_at)
      VALUES(?,?,?,?,?, 'test',1,'approved','manual',?,?)`).run(key, tenant, from, to, type, anchor, nowIso());
    return key;
  }
  const query = { entity_id: root, package_id: pack };
  const inspect = async () => (await request(app).get(url).query(query).set(headers).expect(200)).body;
  return { db, headers, query, inspect, root, target, entity, edge, source };
}

it('counts distinct visible targets and treats a missing minimum as uncertain', async () => {
  const f = await fixture([{ name: 'LINK', domain: 'System', minCount: 2, maxCount: 2 },
    { name: 'OTHER', domain: 'Project', minCount: 1 }]);
  f.edge(f.root, f.target, 'LINK');
  f.edge(f.root, f.target, 'LINK');
  expect(await f.inspect()).toMatchObject({ read_only: true, violations: [],
    uncertain: [{ code: 'MIN_COUNT', relation_type: 'LINK', count: 1, limit: 2 }] });
  f.edge(f.root, f.entity(), 'LINK');
  expect(await f.inspect()).toMatchObject({ violations: [], uncertain: [] });
  f.edge(f.root, f.entity(), 'LINK');
  expect(await f.inspect()).toMatchObject({ violations: [{ code: 'MAX_COUNT', relation_type: 'LINK', count: 3, limit: 2 }], uncertain: [] });
});

it('excludes inaccessible, out-of-pack, superseded and out-of-period facts before counting', async () => {
  const f = await fixture([{ name: 'LINK', minCount: 1, maxCount: 1 }]);
  const otherCollection = id('other');
  f.headers['x-collections'] += ',' + otherCollection;
  const other = await f.source(otherCollection);
  const hidden = f.entity(undefined, 'restricted');
  f.edge(f.root, hidden, 'LINK');
  f.edge(f.root, f.entity(other), 'LINK');
  f.edge(f.root, f.entity(), 'LINK', other);
  f.edge(f.root, f.entity(), 'LINK', null);
  for (const update of ["status='rejected'", "security_label='restricted'", 'superseded=1',
    "valid_from='2099-01-01'", "valid_to='2000-01-01'", "tenant_id='another'"])
    f.db.prepare('UPDATE relations SET ' + update + ' WHERE id=?').run(f.edge(f.root, f.entity(), 'LINK'));
  const result = await f.inspect();
  expect(result).toMatchObject({ violations: [], uncertain: [{ code: 'MIN_COUNT', count: 0 }] });
  expect(JSON.stringify(result)).not.toContain(hidden);
  await request(app).get(url).set(f.headers).query({ ...f.query, entity_id: hidden }).expect(404);
  await request(app).get(url).set(f.headers).query({ ...f.query, entity_id: f.entity(other) }).expect(404);
  await request(app).get(url).set({ ...f.headers, 'x-tenant-id': id('other') }).query(f.query).expect(404);
  await request(app).get(url).set({ ...f.headers, 'x-roles': 'employee' }).query(f.query).expect(403);
  await request(app).get(url).set(f.headers).expect(400);
  f.db.prepare("UPDATE ontology_packs SET status='archived' WHERE id=?").run(f.query.package_id);
  await request(app).get(url).set(f.headers).query(f.query).expect(404);
});

it('detects only strict cycles through visible evidence and reports a traversal limit separately', async () => {
  const f = await fixture([{ name: 'STRICT', acyclic: true }]);
  for (const type of ['NARROWER_THAN_CONCEPT', 'STRICT', 'DEPENDS_ON']) {
    f.edge(f.root, f.target, type);
    const end = f.entity();
    f.edge(f.target, end, type);
    f.edge(end, f.root, type);
  }
  let tail = f.root;
  for (let step = 0; step < 12; step++) {
    const next = f.entity();
    f.edge(tail, next, 'STRICT');
    tail = next;
  }
  const result = await f.inspect();
  expect(result.violations).toHaveLength(2);
  expect(result.violations).toEqual(expect.arrayContaining(['STRICT', 'NARROWER_THAN_CONCEPT'].map(relation_type =>
    expect.objectContaining({ code: 'CYCLE', relation_type }))));
  expect(result.uncertain).toEqual([{ code: 'TRAVERSAL_LIMIT' }]);
  f.db.prepare("UPDATE entities SET security_label='restricted' WHERE id=?").run(f.target);
  expect((await f.inspect()).violations).toEqual([]);
});

it('reports a declared conflict once for the same ordered pair, leaving both assertions in place', async () => {
  const f = await fixture([{ name: 'ALLOWS', conflictsWith: 'BLOCKS' }, { name: 'BLOCKS', conflictsWith: ['ALLOWS'] }]);
  f.edge(f.root, f.target, 'ALLOWS');
  f.edge(f.target, f.root, 'BLOCKS');
  f.edge(f.root, f.entity(), 'BLOCKS');
  expect((await f.inspect()).violations).toEqual([]);
  f.edge(f.root, f.target, 'BLOCKS');
  const expected = [{ code: 'CONFLICT', relation_types: ['ALLOWS', 'BLOCKS'], target_id: f.target }];
  expect((await f.inspect()).violations).toEqual(expected);
  expect((await f.inspect()).violations).toEqual(expected);
});

it('makes a private pack indistinguishable from a nonexistent one', async () => {
  const f = await fixture([{ name: 'LINK', minCount: 1 }]);
  const denied = async (package_id: string) => (await request(app).get(url)
    .set({ ...f.headers, 'x-collections': id('another') }).query({ ...f.query, package_id }).expect(404)).body;
  const missing = await denied(id('missing'));
  expect(await denied(f.query.package_id)).toMatchObject({ code: missing.code, detail: missing.detail });
});

it('diagnoses a tenant without initializing version history or applying an unrequested pack', async () => {
  const f = await fixture([{ name: 'LINK', minCount: 1 }]);
  f.edge(f.root, f.root, 'NARROWER_THAN_CONCEPT');
  f.db.prepare('DELETE FROM ontology_versions WHERE tenant_id=?').run(f.headers['x-tenant-id']);
  f.db.exec(`CREATE TEMP TRIGGER forbid_baseline BEFORE INSERT ON ontology_versions
    BEGIN SELECT RAISE(ABORT, 'read-only history'); END`);
  try {
    const result = await request(app).get(url).set(f.headers).query({ entity_id: f.root }).expect(200);
    expect(result.body).toMatchObject({ ontology_version: CORE_ONTOLOGY_VERSION,
      violations: [{ code: 'CYCLE', relation_type: 'NARROWER_THAN_CONCEPT' }], uncertain: [] });
    expect((await f.inspect()).uncertain).toMatchObject([{ code: 'MIN_COUNT', count: 0 }]);
  } finally {
    f.db.exec('DROP TRIGGER forbid_baseline');
  }
});

it('reports a traversal limit only when a visible ninth hop extends the classification path', async () => {
  const f = await fixture([]);
  const type = 'NARROWER_THAN_CONCEPT';
  const inspect = async () => (await request(app).get(url).set(f.headers).query({ entity_id: f.root }).expect(200)).body;
  let tail = f.root;
  for (let step = 0; step < 8; step++) {
    const next = f.entity();
    f.edge(tail, next, type);
    tail = next;
  }
  const collection = id('private');
  f.edge(tail, f.root, type, await f.source(collection));
  expect(await inspect()).toMatchObject({ violations: [], uncertain: [] });
  f.headers['x-collections'] += ',' + collection;
  expect(await inspect()).toMatchObject({ violations: [], uncertain: [{ code: 'TRAVERSAL_LIMIT' }] });
});

it('honors an explicit opt-out from the default classification cycle diagnostic', async () => {
  const type = 'NARROWER_THAN_CONCEPT';
  const f = await fixture([{ name: type, acyclic: false }]);
  f.edge(f.root, f.target, type);
  f.edge(f.target, f.root, type);
  expect(await f.inspect()).toMatchObject({ violations: [], uncertain: [] });
});

it('counts distinct visible targets in either storage direction for symmetric and inverse rules', async () => {
  const f = await fixture([{ name: 'PEER', symmetric: true, minCount: 1, maxCount: 1 },
    { name: 'PARENT', inverseOf: 'child', minCount: 1, maxCount: 1 }, { name: 'CHILD', minCount: 1, maxCount: 1 }]);
  const hidden = f.entity(undefined, 'restricted');
  for (const type of ['PEER', 'PARENT', 'CHILD']) {
    f.edge(hidden, f.root, type);
    f.edge(f.target, f.root, type);
  }
  expect(await f.inspect()).toMatchObject({ violations: [], uncertain: [] });
  for (const type of ['PEER', 'PARENT', 'CHILD']) f.edge(f.root, f.target, type);
  expect(await f.inspect()).toMatchObject({ violations: [], uncertain: [] });
  f.edge(f.entity(), f.root, 'CHILD');
  expect(await f.inspect()).toMatchObject({ violations: [{ code: 'MAX_COUNT', relation_type: 'PARENT', count: 2 }], uncertain: [] });
});

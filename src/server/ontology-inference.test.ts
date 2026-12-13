import request from 'supertest';
import { expect, it } from 'vitest';
import { createApp } from './app.js';
import { getDb } from './db.js';
import { id, nowIso } from './id.js';
import { ingestDocument } from './ingest.js';
import { applyOntologyPackImport } from './ontology.js';

const app = createApp();
const url = '/api/v1/ontology/inference';

async function fixture(relation_types: object[]) {
  const tenant = id('tenant'), pack = id('pack'), collection = id('collection'), db = getDb();
  const headers = { 'x-tenant-id': tenant, 'x-roles': 'employee', 'x-principal-id': 'reviewer',
    'x-collections': collection, 'x-clearance': 'internal' };
  applyOntologyPackImport(tenant, 'reviewer', pack, collection, { relation_types }, true);
  const source = async (collectionId = collection) => {
    const doc = await ingestDocument({ tenantId: tenant, principalId: 'reviewer', collectionId,
      title: collectionId, filename: 'facts.md', mimeType: 'text/markdown', buffer: Buffer.from('System records for ' + id('doc')) });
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
  return { db, evidence, headers, query, inspect, root, target, entity, edge, source };
}

it('returns a directed fact with its evidence, active version and validity without implying an inverse', async () => {
  const f = await fixture([{ name: 'LINK', label: '연결' }]);
  const edgeId = f.edge(f.root, f.target, 'LINK');
  f.edge(f.entity(), f.root, 'LINK');
  f.db.prepare("UPDATE relations SET valid_from='2020-01-01' WHERE id=?").run(edgeId);
  const result = await f.inspect();
  expect(result).toMatchObject({ read_only: true, truncated: false, entity_id: f.root,
    ontology_version: expect.stringContaining(f.query.package_id),
    items: [{ type: 'LINK', label: '연결', rule: 'direct', conflict: false, ontology_version: result.ontology_version,
      source_id: f.root, source_name: f.root, target_id: f.target, target_name: f.target,
      valid_from: '2020-01-01', valid_to: null, evidence_ids: [f.evidence],
      premises: [{ id: edgeId, evidence_ids: [f.evidence] }] }] });
});

it('reverses both sides of a declared inverse and symmetric facts only for compatible endpoint types', async () => {
  const f = await fixture([{ name: 'P', inverseOf: 'Q' }, { name: 'Q' }, { name: 'PEER', symmetric: true },
    { name: 'INVALID', domain: 'Project', symmetric: true },
    { name: 'WRONG', inverseOf: 'BAD' }, { name: 'BAD', range: 'Project' }]);
  const p = f.edge(f.target, f.root, 'P');
  f.edge(f.target, f.root, 'Q');
  f.edge(f.target, f.root, 'PEER');
  f.edge(f.target, f.root, 'INVALID');
  f.edge(f.root, f.target, 'BAD');
  f.edge(f.target, f.root, 'WRONG');
  f.edge(f.root, f.root, 'PEER');
  const { items } = await f.inspect();
  expect(items).toHaveLength(3);
  expect(items).toEqual(expect.arrayContaining([
    expect.objectContaining({ type: 'Q', rule: 'inverseOf', target_id: f.target, source_id: f.root,
      premises: [expect.objectContaining({ id: p, source_id: f.target, target_id: f.root })] }),
    expect.objectContaining({ type: 'P', rule: 'inverseOf' }),
    expect.objectContaining({ type: 'PEER', rule: 'symmetric' }),
  ]));
});

it('follows only same-predicate transitive paths and ordered two-step chains of direct facts', async () => {
  const f = await fixture([{ name: 'P', transitive: true }, { name: 'Q' }, { name: 'R', propertyChain: ['P','Q'] },
    { name: 'NEVER', propertyChain: ['R','P'] }]);
  const end = f.entity(), tail = f.entity(), evidence = await f.source();
  const first = f.edge(f.root, f.target, 'P');
  const second = f.edge(f.target, end, 'Q', evidence);
  f.db.prepare("UPDATE relations SET valid_from='2020-01-01',valid_to='2040-01-01' WHERE id=?").run(first);
  f.db.prepare("UPDATE relations SET valid_from='2022-01-01',valid_to='2050-01-01' WHERE id=?").run(second);
  f.edge(f.target, end, 'P');
  f.edge(f.target, end, 'P');
  f.edge(end, tail, 'P');
  f.edge(tail, f.root, 'P');
  f.edge(end, tail, 'Q');
  for (const type of ['USES', 'REFERENCES']) {
    f.edge(f.root, f.target, type);
    f.edge(f.target, end, type);
  }
  const { items } = await f.inspect();
  expect(items).toHaveLength(6);
  expect(items).toEqual(expect.arrayContaining([
    expect.objectContaining({ type: 'R', rule: 'propertyChain', target_id: end, valid_from: '2022-01-01',
      valid_to: '2040-01-01', evidence_ids: [f.evidence, evidence],
      premises: [expect.objectContaining({ id: first }), expect.objectContaining({ id: second })] }),
    expect.objectContaining({ type: 'P', rule: 'transitive', target_id: end }),
    expect.objectContaining({ type: 'P', rule: 'transitive', target_id: tail }),
  ]));
});

it('marks conflicting conclusions and withholds conclusions based on disputed premises', async () => {
  const f = await fixture([{ name: 'P', transitive: true, conflictsWith: 'BLOCK' }, { name: 'BLOCK' }]);
  const end = f.entity();
  f.edge(f.root, f.target, 'P');
  f.edge(f.target, end, 'P');
  f.edge(f.root, end, 'BLOCK');
  const result = await f.inspect();
  expect(result.items).toEqual(expect.arrayContaining([
    expect.objectContaining({ type: 'P', target_id: end, conflict: true }),
    expect.objectContaining({ type: 'BLOCK', target_id: end, conflict: true }),
  ]));
  f.edge(f.target, end, 'BLOCK');
  expect((await f.inspect()).items).toHaveLength(2);
  f.edge(f.root, f.target, 'BLOCK');
  expect((await f.inspect()).items).toContainEqual(expect.objectContaining({ type: 'P', target_id: f.target, conflict: true }));
});

it('withholds proofs when a symmetric conclusion disputes a direct premise', async () => {
  const f = await fixture([{ name: 'P', transitive: true, conflictsWith: 'Q' }, { name: 'Q', symmetric: true },
    { name: 'R', propertyChain: ['P', 'P'] }]);
  const end = f.entity();
  f.edge(f.root, f.target, 'P');
  f.edge(f.target, end, 'P');
  f.edge(f.target, f.root, 'Q');
  const { items } = await f.inspect();
  expect(items).toEqual([
    expect.objectContaining({ type: 'P', target_id: f.target, rule: 'direct', conflict: true }),
    expect.objectContaining({ type: 'Q', target_id: f.target, rule: 'symmetric', conflict: true }),
  ]);
});

it('checks inferred conflicts on intermediate edges and transitive prefixes', async () => {
  const f = await fixture([{ name: 'P', transitive: true }, { name: 'Q', symmetric: true, conflictsWith: 'P' }]);
  const middle = f.entity(), end = f.entity();
  f.edge(f.root, f.target, 'P');
  f.edge(f.target, middle, 'P');
  f.edge(middle, end, 'P');
  f.edge(middle, f.root, 'Q');
  const { items } = await f.inspect();
  expect(items).toContainEqual(expect.objectContaining({ type: 'P', target_id: middle, conflict: true }));
  expect(items).not.toContainEqual(expect.objectContaining({ target_id: end }));
  f.edge(middle, f.target, 'Q');
  expect((await f.inspect()).items).not.toContainEqual(expect.objectContaining({ type: 'P', target_id: middle }));
});

it('caps proofs at eight premises even when a shorter unrelated edge brings the last node into view', async () => {
  const f = await fixture([{ name: 'P', transitive: true }]);
  let tail = f.root;
  for (let i = 0; i < 8; i++) {
    const next = f.entity();
    f.edge(tail, next, 'P');
    tail = next;
  }
  expect((await f.inspect()).truncated).toBe(false);
  f.edge(tail, f.target, 'P');
  f.edge(f.root, f.target, 'USES');
  const result = await f.inspect();
  expect(result.truncated).toBe(true);
  expect(result.items).toHaveLength(9);
});

it('rechecks evidence ACLs, source validity and withdrawal for each proof on every read', async () => {
  const f = await fixture([{ name: 'P', transitive: true }]);
  const evidence = await f.source(), end = f.entity();
  f.edge(f.root, f.target, 'P');
  f.edge(f.target, end, 'P', evidence);
  const validity = f.db.prepare(`UPDATE source_provenance SET valid_to=? WHERE version_id IN
    (SELECT f.version_id FROM evidence e JOIN fragments f ON f.id=e.fragment_id WHERE e.id=?)`);
  validity.run('2035-01-01', evidence);
  expect((await f.inspect()).items).toContainEqual(expect.objectContaining({ target_id: end, valid_to: '2035-01-01' }));
  const hidden = async () => {
    const result = await f.inspect();
    expect(result.items).toHaveLength(1);
    expect(JSON.stringify(result)).not.toContain(evidence);
    expect(JSON.stringify(result)).not.toContain(end);
  };
  validity.run('2000-01-01', evidence);
  await hidden();
  validity.run(null, evidence);
  f.db.prepare("UPDATE evidence SET security_label='restricted' WHERE id=?").run(evidence);
  await hidden();
  f.db.prepare("UPDATE evidence SET security_label='internal' WHERE id=?").run(evidence);
  expect((await f.inspect()).items).toHaveLength(2);
  f.db.prepare("UPDATE documents SET status='deleted' WHERE id=(SELECT document_id FROM evidence WHERE id=?)").run(evidence);
  await hidden();
});

it('rejects ambiguous queries, hidden roots and packs while leaving unrequested rules out', async () => {
  const f = await fixture([{ name: 'P', symmetric: true }]);
  f.edge(f.target, f.root, 'P');
  const get = (query: object, headers = f.headers) => request(app).get(url).query(query).set(headers);
  await get({}).expect(400);
  await get({ ...f.query, entity_id: [f.root, f.target] }).expect(400);
  await get({ ...f.query, tenant_id: 'override' }).expect(400);
  await get(f.query, { ...f.headers, 'x-tenant-id': id('other') }).expect(404);
  await get(f.query, { ...f.headers, 'x-collections': id('hidden') }).expect(404);
  await get({ ...f.query, entity_id: f.entity(undefined, 'restricted') }).expect(404);
  expect((await get({ entity_id: f.root }).expect(200)).body.items).toEqual([]);
  expect((await f.inspect()).items).toHaveLength(1);
  expect((await request(app).get(url + '/').query(f.query).set(f.headers).expect(200)).headers['cache-control']).toContain('no-store');
});

it('keeps one conclusion with independent direct, reversed and chained proofs in stable order', async () => {
  const f = await fixture([{ name: 'P', symmetric: true, propertyChain: ['Q', 'R'] }, { name: 'Q' }, { name: 'R' }]);
  const other = await f.source(), middle = f.entity();
  const direct = [f.edge(f.root, f.target, 'P'), f.edge(f.root, f.target, 'P', other)].sort();
  const reversed = f.edge(f.target, f.root, 'P');
  const first = f.edge(f.root, middle, 'Q'), second = f.edge(middle, f.target, 'R', other);
  f.db.prepare("UPDATE relations SET valid_from='2021-01-01' WHERE id=?").run(first);
  f.db.prepare("UPDATE relations SET valid_to='2040-01-01' WHERE id=?").run(second);
  const result = await f.inspect();
  expect(result.items).toHaveLength(2);
  expect(result.items).toContainEqual(expect.objectContaining({
    rule: 'direct', premises: [expect.objectContaining({ id: direct[0] })],
    alternative_proofs: [
      expect.objectContaining({ rule: 'direct', premises: [expect.objectContaining({ id: direct[1] })] }),
      expect.objectContaining({ rule: 'symmetric', premises: [expect.objectContaining({ id: reversed })] }),
      expect.objectContaining({ rule: 'propertyChain', evidence_ids: [f.evidence, other],
        valid_from: '2021-01-01', valid_to: '2040-01-01',
        premises: [expect.objectContaining({ id: first }), expect.objectContaining({ id: second })] }),
    ],
  }));
  expect(result.truncated).toBe(false);
  expect(await f.inspect()).toEqual(result);
});

it('keeps the shortest transitive proofs through a shared suffix and reports omitted paths', async () => {
  const f = await fixture([{ name: 'P', transitive: true }]);
  const join = f.entity();
  f.edge(f.root, join, 'P');
  for (let i = 0; i < 3; i++) {
    const via = f.entity();
    f.edge(f.root, via, 'P');
    f.edge(via, join, 'P');
  }
  f.edge(join, f.target, 'P');
  f.edge(join, f.root, 'P');
  const direct = f.edge(f.root, f.target, 'P');
  const result = await f.inspect();
  expect(result.truncated).toBe(true);
  const conclusion = result.items.find((row: { target_id: string }) => row.target_id === f.target);
  expect(conclusion.premises[0].id).toBe(direct);
  expect(conclusion.alternative_proofs.map((proof: { premises: unknown[] }) => proof.premises.length)).toEqual([2, 3, 3]);
});

it('finds a longer detour even when more than four shorter paths have inferred disputes', async () => {
  const f = await fixture([{ name: 'P', transitive: true }, { name: 'BLOCK', conflictsWith: 'P', symmetric: true }]);
  const join = f.entity();
  for (let i = 0; i < 6; i++) {
    const via = f.entity();
    f.edge(f.root, via, 'P');
    f.edge(via, join, 'P');
    f.edge(join, via, 'BLOCK');
  }
  const a = f.entity(), b = f.entity();
  const valid = [f.edge(f.root, a, 'P'), f.edge(a, b, 'P'), f.edge(b, join, 'P'), f.edge(join, f.target, 'P')];
  const result = await f.inspect();
  expect(result.items).toContainEqual(expect.objectContaining({
    target_id: f.target, rule: 'transitive', premises: valid.map(id => expect.objectContaining({ id })),
  }));
  expect(result.truncated).toBe(false);
  f.edge(b, f.root, 'BLOCK');
  expect((await f.inspect()).items).not.toContainEqual(expect.objectContaining({ target_id: f.target }));
});

it('promotes an accessible inverse proof on withdrawal and hides its evidence when access changes', async () => {
  const f = await fixture([{ name: 'P', inverseOf: 'Q' }, { name: 'Q' }]);
  const other = await f.source();
  const direct = f.edge(f.root, f.target, 'P');
  const inverse = f.edge(f.target, f.root, 'Q', other);
  expect((await f.inspect()).items).toMatchObject([{ rule: 'direct',
    alternative_proofs: [{ rule: 'inverseOf', premises: [{ id: inverse }], evidence_ids: [other] }] }]);
  f.db.prepare("UPDATE evidence SET security_label='restricted' WHERE id=?").run(other);
  const restricted = await f.inspect();
  expect(restricted.items[0]).not.toHaveProperty('alternative_proofs');
  expect(JSON.stringify(restricted)).not.toContain(other);
  f.db.prepare("UPDATE evidence SET security_label='internal' WHERE id=?").run(other);
  f.db.prepare("UPDATE relations SET superseded=1 WHERE id=?").run(direct);
  const remaining = await f.inspect();
  expect(remaining.items).toMatchObject([{ rule: 'inverseOf', evidence_ids: [other] }]);
  expect(remaining.items[0]).not.toHaveProperty('alternative_proofs');
  expect(JSON.stringify(remaining)).not.toContain(direct);
  f.db.prepare("UPDATE documents SET current_version=current_version+1 WHERE id=(SELECT document_id FROM evidence WHERE id=?)").run(other);
  expect((await f.inspect()).items).toEqual([]);
});

it.each(['direct prefix', 'inferred prefix', 'inferred edge'])(
  'keeps an independent chain when a disputed %s blocks the only counterproof', async dispute => {
    const p = { name: 'P', transitive: true, conflictsWith: 'Q' }, q = { name: 'Q', symmetric: true };
    const f = await fixture([...(dispute === 'inferred edge' ? [q, p] : [p, q]),
      { name: 'R', propertyChain: ['Q', 'S'] }, { name: 'S' }]);
    const b = f.entity(), c = f.entity(), d = f.entity();
    f.edge(f.root, b, 'P');
    f.edge(b, c, 'P');
    f.edge(c, d, 'P');
    if (dispute === 'direct prefix') f.edge(f.root, c, 'Q');
    else f.edge(c, dispute === 'inferred prefix' ? f.root : b, 'Q');
    f.edge(f.root, d, 'Q');
    f.edge(d, f.target, 'S');
    const { items } = await f.inspect();
    expect(items).toContainEqual(expect.objectContaining({ type: 'Q', target_id: d, conflict: false }));
    expect(items).toContainEqual(expect.objectContaining({ type: 'R', target_id: f.target }));
  },
);

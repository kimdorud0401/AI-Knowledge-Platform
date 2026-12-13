import request from 'supertest';
import { expect, it } from 'vitest';
import { createApp } from './app.js';
import { getDb } from './db.js';
import { activeOntologyPackForCollection, applyOntologyPackImport, getOntologyPack } from './ontology.js';
import { ensureWorldHistoryOntology, WORLD_HISTORY_ONTOLOGY_ID } from './world-history-ontology.js';

const app = createApp();
const url = '/api/v1/ontology/packs';
const headers = { 'x-tenant-id': 'acme', 'x-roles': 'knowledge-curator', 'x-principal-id': 'curator',
  'x-collections': 'col_product,col_security', 'x-clearance': 'restricted' };

async function create(name: string, collection_id: string | null, status = 'active') {
  const result = await request(app).post(url).set(headers).send({ name, collection_id, status }).expect(201);
  return String(result.body.id);
}

async function catalog() {
  const result = await request(app).get(url).set(headers).expect(200);
  return result.body.packs as Array<{ id: string; status: string; checks: Array<{ code: string }> }>;
}

it('applies the newly created pack and preserves other collections and unlinked packs', async () => {
  const hidden = await create('Security', 'col_security');
  const unlinked = await create('Shared', null);
  const old = await create('Original', 'col_product');
  const replacement = await create('Replacement', 'col_product');
  expect(activeOntologyPackForCollection('acme', 'col_product')).toBe(replacement);
  expect(activeOntologyPackForCollection('acme', 'col_security')).toBe(hidden);
  const packs = await catalog();
  expect(packs.find(pack => pack.id === old)?.status).toBe('paused');
  expect(packs.find(pack => pack.id === unlinked)?.status).toBe('active');
});

it('switches the applied pack on activation or move only after collection access checks', async () => {
  const original = await create('First', 'col_product');
  const destination = await create('Destination', 'col_security');
  const draft = await create('Draft', 'col_product', 'draft');
  expect(activeOntologyPackForCollection('acme', 'col_product')).toBe(original);
  await request(app).patch(`${url}/${draft}`).set(headers).send({ status: 'active' }).expect(200);
  expect(activeOntologyPackForCollection('acme', 'col_product')).toBe(draft);

  const move = () => request(app).patch(`${url}/${draft}`).set(headers).send({ collection_id: 'col_security' });
  await move().set('x-collections', 'col_product').expect(404);
  expect(activeOntologyPackForCollection('acme', 'col_security')).toBe(destination);
  await move().expect(200);
  expect(activeOntologyPackForCollection('acme', 'col_product')).toBeUndefined();
  expect(activeOntologyPackForCollection('acme', 'col_security')).toBe(draft);
  expect((await catalog()).find(pack => pack.id === destination)?.status).toBe('paused');
});

it('replaces the active pack only when an import applies new definitions', async () => {
  const active = await create('Current', 'col_product');
  const paused = await create('Incoming', 'col_product', 'paused');
  const save = (id: string, classes: unknown[]) =>
    applyOntologyPackImport('acme', 'curator', id, 'col_product', { classes }, true);
  const selected = () => activeOntologyPackForCollection('acme', 'col_product');
  expect(save(paused, [])).toBe(0);
  expect(selected()).toBe(active);
  expect(() => save('invalid_import', [{ name: 'Invalid', subClassOf: 'Missing' }])).toThrow(/subClassOf/);
  expect(selected()).toBe(active);
  expect(save('empty_import', [])).toBe(0);
  expect(selected()).toBe(active);
  expect(save(paused, ['IncomingClass'])).toBe(1);
  expect(selected()).toBe(paused);
  expect(save('new_import', ['NewClass'])).toBe(1);
  expect(selected()).toBe('new_import');
  expect(save(paused, ['IncomingClass'])).toBe(0);
  expect(selected()).toBe('new_import');
});

it('warns on both legacy active packs until a curator resolves the conflict', async () => {
  const first = await create('Legacy', 'col_product');
  const second = await create('Duplicate', 'col_product', 'paused');
  // Simulate a database from before collection-level activation was enforced.
  getDb().prepare("UPDATE ontology_packs SET status = 'active' WHERE id = ?").run(second);
  await request(app).patch(`${url}/${first}`).set(headers).send({ name: 'Renamed' }).expect(200);
  const packs = await catalog();
  const warning = expect.objectContaining({ code: 'multiple_active_packs', severity: 'warning' });
  for (const id of [first, second]) {
    expect(packs.find(pack => pack.id === id)).toMatchObject({
      status: 'active', health: 'warning', checks: expect.arrayContaining([warning]),
    });
  }
  expect(activeOntologyPackForCollection('acme', 'col_product')).toBeUndefined();
  await request(app).patch(`${url}/${second}`).set(headers).send({ status: 'paused' }).expect(200);
  expect(activeOntologyPackForCollection('acme', 'col_product')).toBe(first);
  expect((await catalog()).flatMap(pack => pack.checks)).not.toContainEqual(warning);
});

it('keeps a manual pack active when the bundled world history ontology is first installed', () => {
  const collection = 'col_world_history';
  applyOntologyPackImport('acme', 'curator', 'user_history', collection, { classes: ['CustomPeriod'] }, true);
  ensureWorldHistoryOntology('acme', collection);
  expect(activeOntologyPackForCollection('acme', collection)).toBe('user_history');
  expect(getOntologyPack('acme', WORLD_HISTORY_ONTOLOGY_ID)?.status).toBe('paused');
});

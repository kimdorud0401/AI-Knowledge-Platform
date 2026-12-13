import request from 'supertest';
import { expect, it } from 'vitest';
import { createApp } from './app.js';
import { id } from './id.js';
import { applyOntologyPackImport, CORE_ONTOLOGY_VERSION } from './ontology.js';
import { getDb } from './db.js';

const app = createApp();
const url = '/api/v1/ontology/export';
const headers = { 'x-tenant-id': id('tenant'), 'x-roles': 'knowledge-curator', 'x-principal-id': 'reviewer',
  'x-collections': id('collection'), 'x-clearance': 'internal' };

it('restricts downloads of saved definitions to human curators and administrators', async () => {
  await request(app).get(url).set({ ...headers, 'x-roles': 'employee' }).expect(403);
});

it('hides inaccessible, archived and foreign packs like missing packs', async () => {
  const pack = id('pack');
  applyOntologyPackImport(headers['x-tenant-id'], 'reviewer', pack, headers['x-collections'],
    { classes: [{ name: 'PrivateClass' }] }, true);
  const denied = async (package_id: string, overrides = {}) =>
    (await request(app).get(url).set({ ...headers, ...overrides }).query({ package_id }).expect(404)).body;
  const { code, detail } = await denied(id('missing'));
  expect(await denied(pack, { 'x-collections': id('other') })).toMatchObject({ code, detail });
  expect(await denied(pack, { 'x-tenant-id': id('other') })).toMatchObject({ code, detail });
  getDb().prepare("UPDATE ontology_packs SET status='archived' WHERE id=?").run(pack);
  expect(await denied(pack)).toMatchObject({ code, detail });
});

it('rejects blank, repeated or unsupported export parameters', async () => {
  for (const query of ['package_id=%20', 'package_id=a&package_id=b', 'tenant_id=other'])
    await request(app).get(url + '?' + query).set(headers).expect(400);
});

it('downloads the default JSON-LD definition without initializing tenant history or applying a pack', async () => {
  const tenant = id('tenant');
  applyOntologyPackImport(tenant, 'reviewer', id('pack'), headers['x-collections'],
    { classes: [{ name: 'PackOnly' }] }, true);
  const db = getDb();
  db.prepare('DELETE FROM ontology_versions WHERE tenant_id=?').run(tenant);
  db.exec(`CREATE TEMP TRIGGER forbid_baseline BEFORE INSERT ON ontology_versions
    BEGIN SELECT RAISE(ABORT, 'read-only history'); END`);
  try {
    const result = await request(app).get(url).set({ ...headers, 'x-tenant-id': tenant })
      .expect(200).expect('Content-Type', /^application\/ld\+json\b/)
      .expect('Content-Disposition', 'attachment; filename="ontology.jsonld"')
      .expect('Cache-Control', 'private, no-store').expect('X-Content-Type-Options', 'nosniff');
    expect(result.body['@context']).toMatchObject({ '@version': 1.1 });
    expect(result.body['@graph']).toContainEqual(expect.objectContaining({ 'owl:versionInfo': CORE_ONTOLOGY_VERSION }));
    expect(result.text).not.toContain('PackOnly');
  } finally {
    db.exec('DROP TRIGGER forbid_baseline');
  }
});

it('includes the saved class and version of a readable active pack for an administrator', async () => {
  const pack = id('pack');
  applyOntologyPackImport(headers['x-tenant-id'], 'reviewer', pack, headers['x-collections'],
    { classes: [{ name: 'SavedClass' }] }, true);
  const result = await request(app).get(url).set({ ...headers, 'x-roles': 'admin' }).query({ package_id: pack }).expect(200);
  expect(result.body['@graph']).toContainEqual(expect.objectContaining({ 'paikp:name': 'SavedClass' }));
  expect(result.body['@graph']).toContainEqual(expect.objectContaining({ 'owl:versionInfo': expect.stringContaining(pack) }));
  expect(result.text).not.toContain('reviewer');
});

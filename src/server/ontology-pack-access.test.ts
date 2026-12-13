import request from 'supertest';
import { expect, it } from 'vitest';
import { createApp } from './app.js';
import { id, stableId } from './id.js';
import type { Principal } from '../shared/types.js';
import { ensureAutomaticOntology } from './automatic-knowledge.js';
import { applyOntologyPackImport, getEffectiveOntology, proposeOntologyExtension } from './ontology.js';

const app = createApp();
const curator = { 'x-tenant-id': 'acme', 'x-principal-id': id('curator'), 'x-roles': 'knowledge-curator', 'x-collections': 'col_security' };
const restricted = { ...curator, 'x-collections': 'col_product' };

function propose(headers: typeof curator, scope: object, key = id('req')) {
  return request(app).post('/api/v1/ontology/extensions').set(headers).set('idempotency-key', key)
    .send({ ...scope, classes: ['ReviewPolicy'] });
}

it('checks collection access for all package scope forms and keeps denied changes out of history', async () => {
  const { body: pack } = await request(app).post('/api/v1/ontology/packs').set(curator)
    .send({ name: 'Security policy', collection_id: 'col_security', status: 'draft' }).expect(201);
  for (const scope of [
    { scope_type: 'package', package_id: pack.id },
    { scope: 'package', package_id: pack.id },
    { scope: { type: 'package', package_id: pack.id } },
    { scope: { type: 'package', id: pack.id } },
  ]) await propose(restricted, scope).expect(404);
  const history = await request(app).get('/api/v1/ontology/extensions').query({ package_id: pack.id }).set(curator).expect(200);
  expect(history.body.extensions).toEqual([]);
  await propose(curator, { scope: { type: 'package', package_id: pack.id } }).expect(201);
});

it('never creates a pack implicitly when a proposal targets a missing ID', async () => {
  const tenantId = id('tenant'), packageId = id('pack');
  const principal: Principal = {
    tenantId, principalId: 'reviewer', displayName: 'Reviewer', roles: ['knowledge-curator'],
    collectionIds: [], projectIds: [], clearance: 'internal', locale: 'en',
  };
  const headers = { ...curator, 'x-tenant-id': tenantId };
  const scope = { scope: { type: 'package', package_id: packageId } };
  await propose(headers, scope).expect(404);
  expect(() => proposeOntologyExtension(tenantId, principal, { ...scope, classes: ['Policy'] }, id('trc')))
    .toThrow(expect.objectContaining({ status: 404, code: 'ONTOLOGY_PACK_NOT_FOUND' }));
  await request(app).get('/api/v1/ontology/extensions').query({ package_id: packageId }).set(headers).expect(404);
});

it('keeps automatic pack creation independent from another tenant with the same imported pack ID', async () => {
  const tenantId = id('tenant'), otherTenant = id('tenant'), collectionId = id('col');
  await request(app).post('/api/v1/collections').set({ ...curator, 'x-tenant-id': tenantId, 'x-roles': 'knowledge-admin' })
    .set('idempotency-key', id('req')).send({ id: collectionId, name: 'Reference' }).expect(201);
  const packageId = stableId('opk', `${tenantId}:automatic-ontology:${collectionId}`);
  applyOntologyPackImport(otherTenant, 'importer', packageId, id('col'), { classes: ['OtherPolicy'] }, true);
  expect(ensureAutomaticOntology(tenantId, collectionId)).toBe(packageId);
  expect(getEffectiveOntology(tenantId, packageId).classes).not.toContain('OtherPolicy');
  expect(getEffectiveOntology(otherTenant, packageId).classes).toContain('OtherPolicy');
});

it('rechecks access before returning a cached package extension', async () => {
  const { body: pack } = await request(app).post('/api/v1/ontology/packs').set(curator)
    .send({ name: 'Confidential draft', collection_id: 'col_security', status: 'draft' }).expect(201);
  const key = id('req'), scope = { scope: { type: 'package', package_id: pack.id } };
  await propose(curator, scope, key).expect(201);
  await propose(restricted, scope, key).expect(404);
});
